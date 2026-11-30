/** Helper GitHub dùng chung cho mọi nhóm tool: client REST, mã hoá đường dẫn, schema chung. */
import { cfg } from "./config.js";

/**
 * Gọi GitHub REST API. Trả JSON đã parse (hoặc text nếu phản hồi không phải JSON, vd. diff/log).
 * opts: { accept, base, raw (body nhị phân), contentType }
 */
export async function gh(token, method, path, body, opts = {}) {
  const raw = opts.raw !== undefined;
  const res = await fetch((opts.base || cfg.ghApi) + path, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: opts.accept || "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "github-mcp-server",
      ...(raw ? { "Content-Type": opts.contentType || "application/octet-stream" } : body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: raw ? opts.raw : body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) {
    let detail = data && typeof data === "object" ? data.message || JSON.stringify(data) : text || res.statusText;
    if (/workflow[`'" ]*scope/i.test(detail)) {
      detail += " — HINT: this token lacks the `workflow` scope, which GitHub requires to create/edit/delete files in .github/workflows/. Reconnect the connector (remove it, add it again, approve the new permission) and make sure GITHUB_SCOPES on the server includes `workflow`.";
    }
    throw Object.assign(new Error(`GitHub API ${res.status} on ${method} ${path.split("?")[0]}: ${detail}`), { status: res.status, data });
  }
  return data;
}

export const ep = (p) => String(p).replace(/^\/+/, "").split("/").map(encodeURIComponent).join("/");
export const qs = (o) => {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null && v !== "") u.set(k, String(v));
  const s = u.toString();
  return s ? `?${s}` : "";
};
export const R = (a) => `/repos/${encodeURIComponent(a.owner)}/${encodeURIComponent(a.repo)}`;
export const cleanPath = (p) => String(p).replace(/^\/+/, "");
export const toB64 = (content, encoding) =>
  encoding === "base64" ? String(content).replace(/\s+/g, "") : Buffer.from(String(content), "utf8").toString("base64");

export function need(a, ...keys) {
  const miss = keys.filter((k) => a[k] === undefined || a[k] === null || a[k] === "");
  if (miss.length) throw new Error(`Missing required argument(s): ${miss.join(", ")}`);
}

export async function defaultBranch(t, a) {
  const r = await gh(t, "GET", R(a));
  return r.default_branch;
}

/**
 * Chuẩn hoá mốc thời gian `at` về ISO 8601 UTC.
 * Nếu chỉ truyền ngày YYYY-MM-DD (không có phần giờ), tự động mở rộng tới cuối ngày đó theo giờ VN (+07:00)
 * để không bỏ sót các commit trong ngày được hỏi.
 */
export function normalizeAtTimestamp(at) {
  const raw = String(at ?? "").trim();
  if (!raw) throw new Error("`at` must be a non-empty date or ISO 8601 timestamp.");
  let parsed;
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    parsed = new Date(`${raw}T23:59:59.999+07:00`);
  } else {
    parsed = new Date(raw);
  }
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid \`at\` timestamp: "${raw}". Use YYYY-MM-DD or ISO 8601 format (e.g. 2026-02-15 or 2026-02-15T14:00:00Z).`);
  }
  return parsed.toISOString();
}

/**
 * Phân giải `ref` hoặc mốc thời gian `at` thành commit SHA (và metadata commit nếu dùng `at`).
 * - Nếu có `ref` (hoặc không có `at`): trả `{ ref: a.ref, resolved_commit: null }`.
 * - Nếu chỉ có `at`: tra commit mới nhất trước/tại thời điểm `until` trên branch (mặc định default branch)
 *   và trả `{ ref: c.sha, resolved_commit: { sha, date, message, url } }`.
 */
export async function resolveRefAt(t, a) {
  if (a.ref) return { ref: a.ref, resolved_commit: null };
  if (a.at === undefined || a.at === null || String(a.at).trim() === "") {
    return { ref: undefined, resolved_commit: null };
  }
  const until = normalizeAtTimestamp(a.at);
  const sha = a.branch || undefined;
  const list = await gh(t, "GET", `${R(a)}/commits${qs({ sha, until, per_page: 1 })}`);
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error(`No commits found in ${a.owner}/${a.repo}${sha ? ` on branch "${sha}"` : ""} at or before ${until}.`);
  }
  const c = list[0];
  return {
    ref: c.sha,
    resolved_commit: {
      sha: c.sha,
      date: c.commit?.committer?.date || c.commit?.author?.date || null,
      message: c.commit?.message || null,
      url: c.html_url || null,
      requested_at: String(a.at).trim(),
      resolved_until: until,
    },
  };
}

/** SHA đầu branch, null nếu branch chưa tồn tại. */
export async function branchHead(t, a, branch) {
  try {
    const r = await gh(t, "GET", `${R(a)}/git/ref/heads/${ep(branch)}`);
    return r.object.sha;
  } catch (e) {
    if (e.status === 404) return null;
    if (e.status === 409) throw new Error("Repository is empty. Create the first file with create_file, then use commit_changes/push_changes.");
    throw e;
  }
}

export async function pushRef(t, a, branch, sha, force) {
  const head = await branchHead(t, a, branch);
  try {
    if (head) {
      await gh(t, "PATCH", `${R(a)}/git/refs/heads/${ep(branch)}`, { sha, force: !!force });
      return { created: false };
    }
    await gh(t, "POST", `${R(a)}/git/refs`, { ref: `refs/heads/${branch}`, sha });
    return { created: true };
  } catch (e) {
    if (e.status === 422 && /fast.?forward/i.test(e.message)) {
      throw new Error(`Push rejected: not a fast-forward (branch "${branch}" moved). Re-run commit_changes on top of the current head, or pass force=true to overwrite.`);
    }
    throw e;
  }
}

/* ---- tiện ích rút gọn dữ liệu cho gọn token ---- */
export const login = (x) => x?.login ?? null;
export const logins = (arr) => (arr || []).map((x) => x.login);
export const labelNames = (arr) => (arr || []).map((l) => (typeof l === "string" ? l : l.name));
export const pageQ = (a, def = 30) => ({
  per_page: Math.min(Math.max(Number(a.per_page) || def, 1), 100),
  page: Math.max(Number(a.page) || 1, 1),
});
export const clipText = (s, max) => {
  const str = String(s ?? "");
  return str.length > max ? `${str.slice(0, max)}\n…(truncated, ${str.length - max} more chars)` : str;
};

/* ---- schema dùng chung ---- */
export const OWNER = { type: "string", description: "Repository owner (user or organization), e.g. Tuanphong3108" };
export const REPO = { type: "string", description: "Repository name, e.g. github" };
export const BRANCH = { type: "string", description: "Branch name. Defaults to the repository's default branch." };
export const ENCODING = { type: "string", enum: ["utf-8", "base64"], description: "How `content` is encoded. Use base64 for binary files. Default utf-8." };
export const PAGE_PROPS = {
  per_page: { type: "integer", description: "1-100, default 30." },
  page: { type: "integer", description: "Page number, default 1." },
};

export const tool = (name, description, properties, required, handler, annotations = {}) => ({
  name,
  description,
  inputSchema: { type: "object", properties, required },
  annotations,
  handler,
});

/** Chấp nhận mảng hoặc chuỗi "a,b,c" (Gemini đôi khi gửi chuỗi thay vì mảng). */
export const arr = (v) => (v === undefined || v === null ? undefined : Array.isArray(v) ? v : String(v).split(",").map((s) => s.trim()).filter(Boolean));

/** Chấp nhận object hoặc chuỗi JSON. */
export const obj = (v, name = "value") => {
  if (v === undefined || v === null) return undefined;
  if (typeof v === "object") return v;
  try {
    return JSON.parse(String(v));
  } catch {
    throw new Error(`\`${name}\` must be an object (or a valid JSON string).`);
  }
};

/** Chỉ lấy các key được truyền (khác undefined) từ `a`. */
export const pick = (a, keys) => Object.fromEntries(keys.filter((k) => a[k] !== undefined).map((k) => [k, a[k]]));
