import { FUNCTIONS_BASE_URL } from "./config";

// Các trường thô trả về từ scrapeLaw (giống output /api/url gốc).
export type RawLaw = {
  content: string;
  lawNumber: string;
  unitPublish: string;
  lawKind: string;
  nameSign: string;
  lawDaySign: string;
  lawDayActive: string; // không scrape được; tính khi processLaw, có thể override
  lawNameDisplay: string; // tên hiển thị, tính khi processLaw
  lawDescription: string;
  lawRelated: string;
  roleSign: string;
  // Bảng trong nội dung (functions/lib/lawTables.js): content có các dòng mang
  // tiền tố vô hình trỏ tới bảng theo id.
  tables?: LawTableData[];
  // Phụ lục / văn bản kèm theo sau chữ ký, đã bỏ biểu mẫu (functions/lib/lawAppendix.js).
  // processLaw nối chúng vào cuối data (khóa bắt đầu bằng U+2062).
  appendix?: { title: string; text: string }[];
  // Tên mọi phụ lục thấy trên trang (cả phụ lục biểu mẫu) — để processLaw dò phụ lục thiếu.
  appendixSeen?: { titles: string[]; hadForms: boolean };
  // luatvietnam.vn chưa làm xong văn bản: "word" = chưa dựng xong bản Word,
  // "noi-dung" = chưa có nội dung (chỉ PDF). null = đã hoàn chỉnh. LawScreen cảnh báo + hỏi trước khi push.
  dangCapNhat?: { kieu: "word" | "noi-dung"; thongBao: string } | null;
};

export type LawTableCell = { t: string; cs?: number; rs?: number; b?: number; a?: string };
export type LawTableData = { id: number; w: number[]; rows: LawTableCell[][] };

export type ProcessResult = {
  lawInfo: Record<string, any>;
  output: string;
  fullText: string;
  data: any;
  lawNumberForPush: string;
  tables: LawTableData[]; // chỉ các bảng còn nằm trong data
  // Phụ lục nội dung có nhắc mà trang chưa đăng -> LawScreen chặn push.
  missingAppendix?: string[];
};

// Đọc body JSON; server trả trang HTML (404 khi function chưa deploy, 5xx...)
// thì báo lỗi rõ ràng thay vì "JSON Parse error: Unexpected character: <".
async function readJSON(res: Response, path: string): Promise<any> {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    const name = path.split("?")[0];
    throw new Error(
      res.status === 404
        ? `Không tìm thấy function "${name}" (404) — chưa deploy?`
        : `HTTP ${res.status}: server không trả JSON (${name})`,
    );
  }
}

async function getJSON(path: string): Promise<any> {
  const res = await fetch(`${FUNCTIONS_BASE_URL}/${path}`);
  const json = await readJSON(res, path);
  if (!res.ok || json.success === false) {
    throw new Error(json.error || `HTTP ${res.status}`);
  }
  return json;
}

async function postJSON(path: string, body: any): Promise<any> {
  const res = await fetch(`${FUNCTIONS_BASE_URL}/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = await readJSON(res, path);
  if (!res.ok || json.success === false) {
    throw new Error(json.error || `HTTP ${res.status}`);
  }
  return json;
}

// GET /check -> danh sách đã lọc bỏ văn bản đã có trong Mongo
export async function check(
  url: string,
): Promise<{ content: Record<string, string>; total: number; hidden: number; dedupError: string | null }> {
  const json = await getJSON(`check?url=${encodeURIComponent(url)}`);
  return {
    content: json.content || {},
    total: json.total || 0,
    hidden: json.hidden || 0,
    dedupError: json.dedupError || null,
  };
}

// GET /scrapeLaw -> các trường thô của 1 văn bản
export async function scrapeLaw(url: string): Promise<RawLaw> {
  const json = await getJSON(`scrapeLaw?url=${encodeURIComponent(url)}`);
  return json.data as RawLaw;
}

// POST /processLaw -> chuẩn hoá + chuyển đổi (chưa ghi DB)
export async function processLaw(raw: RawLaw): Promise<ProcessResult> {
  const json = await postJSON("processLaw", raw);
  return json as ProcessResult;
}

// GET /checkExists -> văn bản đã có trong Mongo chưa
export async function checkExists(id: string): Promise<boolean> {
  const json = await getJSON(`checkExists?id=${encodeURIComponent(id)}`);
  return !!json.exists;
}

// POST /suggestByIds -> { [lawId]: tên } cho các lawId ĐÃ CÓ trong Mongo.
// Dùng để bôi đậm "văn bản liên quan" nào đã tồn tại (thay suggestMap local).
export async function suggestByIds(ids: string[]): Promise<Record<string, string>> {
  const json = await postJSON("suggestByIds", { ids });
  return (json.map || {}) as Record<string, string>;
}

// POST /pushLaw -> embed + Firestore + Mongo. force=true để ghi đè bản cũ.
export async function pushLaw(payload: {
  lawInfo: Record<string, any>;
  data: any;
  fullText: string;
  tables?: LawTableData[];
  force?: boolean;
  jobId?: string; // để theo dõi tiến trình qua getPushProgress
}): Promise<{
  success: boolean;
  duplicate?: boolean;
  lawNumberForPush: string;
  chunks?: number;
  chunksOk?: boolean;
  chunksError?: string | null;
  mongoOk?: boolean;
}> {
  // Không dùng postJSON: cần giữ lại cờ duplicate (server trả success:false khi trùng).
  // Văn bản lớn embed vài phút: kết nối có thể bị cắt (Cloudflare ~100s, mạng chập) trong khi
  // server VẪN chạy tiếp. Các lỗi đó gắn cờ `uncertain` để màn hình hỏi pushProgress lấy kết quả thật.
  const uncertain = (msg: string) => Object.assign(new Error(msg), { uncertain: true });
  let res: Response;
  try {
    res = await fetch(`${FUNCTIONS_BASE_URL}/pushLaw`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch (e: any) {
    throw uncertain(e?.message || String(e));
  }
  let json: any;
  try {
    json = await res.json();
  } catch {
    throw uncertain(`HTTP ${res.status}`); // trang lỗi HTML của gateway (524/504...)
  }
  if (!res.ok && !json.duplicate) {
    if (json.busy) throw new Error(json.error);
    if ([502, 503, 504, 524].includes(res.status)) throw uncertain(json.error || `HTTP ${res.status}`);
    throw new Error(json.error || `HTTP ${res.status}`);
  }
  return json;
}

// GET /pushProgress -> tiến trình của 1 lần pushLaw (theo jobId app tự tạo).
//   stage: "start" | "embed" (đang embed done/total chunk) | "mongo" | "done" | "error"
export type PushProgress = {
  found: boolean;
  stage?: "start" | "embed" | "mongo" | "done" | "error";
  done?: number;
  total?: number;
  failed?: number;
  error?: string;
};

export async function getPushProgress(jobId: string): Promise<PushProgress> {
  return (await getJSON(`pushProgress?jobId=${encodeURIComponent(jobId)}`)) as PushProgress;
}

export function newJobId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

// ─── AppConfig (LawMachine.AppConfig) ───────────────────────────────────────────
export type AppConfigDoc = { _id: string; [field: string]: any };

// GET /getAppConfig -> tất cả doc cấu hình
// Mức dùng neuron Workers AI hôm nay (functions/neuronUsage -> Worker law-embed /v1/usage).
export type NeuronUsage = {
  day: string; // YYYY-MM-DD theo UTC
  now: string; // ISO, giờ của Worker
  resetAt: string; // ISO, 00:00 UTC hôm sau
  freeLimit: number; // 10.000
  totalNeurons: number | null; // null khi Analytics lỗi / chưa cấu hình
  byModel: { model: string; neurons: number }[];
  llmNeurons: number; // bộ đếm LLM riêng của Worker (KV)
  embedNeurons?: number; // bộ đếm embedding riêng của Worker (KV, ước tính)
  source?: "analytics" | "estimate"; // estimate = Analytics lỗi, dùng số tự đếm
  cap: number; // trần neuron LLM/ngày
  analyticsError: string | null;
};

export async function getNeuronUsage(): Promise<NeuronUsage> {
  return (await getJSON("neuronUsage")) as NeuronUsage;
}

export async function getAppConfig(): Promise<AppConfigDoc[]> {
  const json = await getJSON("getAppConfig");
  return (json.docs || []) as AppConfigDoc[];
}

// POST /saveAppConfig -> ghi đè toàn bộ field của doc (upsert), trả doc đã lưu
export async function saveAppConfig(id: string, doc: Record<string, any>): Promise<AppConfigDoc> {
  const json = await postJSON("saveAppConfig", { id, doc });
  return json.doc as AppConfigDoc;
}

// POST /saveAppConfig { delete: true } -> xoá hẳn doc
export async function deleteAppConfig(id: string): Promise<void> {
  await postJSON("saveAppConfig", { id, delete: true });
}

// ─── DefaultLaws (LawMachine.DefaultLaws) ───────────────────────────────────────
// Văn bản app lawMachine tự tải về máy khi người dùng mới cài app.
export type LawBrief = {
  lawNameDisplay?: string;
  lawDescription?: string;
  lawDaySign?: string;
  lawDayActive?: string;
};
export type DefaultLawDoc = { _id: string; order: number; addedAt?: string; info: LawBrief | null };

// GET /getDefaultLaws -> danh sách theo order (info null = văn bản không còn trong DB)
export async function getDefaultLaws(): Promise<DefaultLawDoc[]> {
  const json = await getJSON("getDefaultLaws");
  return (json.docs || []) as DefaultLawDoc[];
}

// GET /searchLaws -> văn bản trong DB khớp số hiệu / tên / trích yếu
export async function searchLaws(q: string): Promise<{ _id: string; info: LawBrief }[]> {
  const json = await getJSON(`searchLaws?q=${encodeURIComponent(q)}`);
  return json.items || [];
}

export async function addDefaultLaw(id: string): Promise<void> {
  await postJSON("saveDefaultLaws", { action: "add", id });
}

export async function removeDefaultLaw(id: string): Promise<void> {
  await postJSON("saveDefaultLaws", { action: "remove", id });
}

// ghi lại thứ tự tải (order = vị trí trong ids)
export async function orderDefaultLaws(ids: string[]): Promise<void> {
  await postJSON("saveDefaultLaws", { action: "order", ids });
}
