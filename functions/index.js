/**
 * Cloud Functions cho lawRNTool.
 * Thay puppeteer bằng fetch + cheerio; embed qua Ollama remote; push toàn bộ vào MongoDB.
 *
 * Endpoints (HTTP v2):
 *   GET  /check?url=...      -> quét trang danh sách  -> { content: {tên: href} }
 *   GET  /scrapeLaw?url=...  -> quét 1 văn bản        -> { data: {...trường thô} }
 *   POST /processLaw         -> chuẩn hoá + chuyển đổi -> { lawInfo, output, fullText, data, lawNumberForPush }
 *   POST /pushLaw            -> embed + Mongo (metadata + ragdb.chunks) -> { success, lawNumberForPush, ... }
 */

const { onRequest } = require("firebase-functions/https");
const { setGlobalOptions } = require("firebase-functions");
const logger = require("firebase-functions/logger");

const crypto = require("crypto");
const { MongoClient } = require("mongodb");

const scrape = require("./lib/scrape");
const convert = require("./lib/convert");
const pipeline = require("./lib/pipeline");
const { missingLawInfo } = require("./lib/lawInfoCheck");
const { pruneTables, stripTableMarks } = require("./lib/lawTables");

// Chuỗi kết nối Mongo đọc từ .env — KHÔNG hardcode để tránh lộ trên GitHub.
//   MONGODB_URI      -> LawMachine (metadata: LawCollection, LawSearch*)
//   MONGODB_URI_RAG  -> ragdb (collection `chunks` + index $vectorSearch cho AI)

setGlobalOptions({ region: "asia-southeast1", maxInstances: 10 });

// ─── Mongo client dùng lại giữa các lần gọi (warm instance) ────────────────────
let mongoClientPromise = null;
function getMongo() {
  if (!mongoClientPromise) {
    mongoClientPromise = new MongoClient(process.env.MONGODB_URI).connect();
  }
  return mongoClientPromise;
}

// Client riêng cho ragdb (chunks vector search) — server/cred khác MONGODB_URI.
let ragClientPromise = null;
function getRagMongo() {
  if (!ragClientPromise) {
    ragClientPromise = new MongoClient(process.env.MONGODB_URI_RAG).connect();
  }
  return ragClientPromise;
}
const RAG_DB = "ragdb";
const RAG_CHUNKS = "chunks";

// ─── ObjectLawPair: bản đồ tra "luật liên quan" ─────────────────────────────────
// Trước đây bundle sẵn functions/lib/ObjectLawPair.json (read-only, đóng băng theo
// mỗi lần deploy -> lỗi thời). Giờ dựng trực tiếp từ Mongo LawMachine.LawSearchDescription
// — CHÍNH collection mà pushLaw đã ghi và backend web đang đối chiếu -> web + RN dùng
// chung một nguồn, tự cập nhật sau mỗi push, không cần collection/migration riêng.
//
// Map 2 CHIỀU — khớp hệt nextLawTool /api/getlawjson để convert.getLawRelated
// resolve được cả trích dẫn dạng TÊN lẫn dạng SỐ HIỆU:
//   - normalize(lawNameDisplay) -> _id  : chỉ với luật có chữ "Luật". Nhờ chiều này,
//     trích dẫn "Căn cứ Luật ... năm YYYY" (không có số hiệu trong văn bản) được
//     nhánh 1 của getLawRelated tra ra số hiệu -> { số hiệu: tên trích dẫn }.
//   - _id -> lawDescription             : trích dẫn bằng số hiệu -> lấy mô tả DB.
// Số hiệu là key sạch (không dấu cách) nên qua được bộ lọc cuối; trích dẫn không
// tra được vẫn ở dạng { số hiệu: 0 }. Trích dẫn dạng tên KHÔNG khớp DB (key có dấu
// cách) bị bộ lọc cuối loại — đúng như nextLawTool.
//
// Cache trong RAM mỗi warm instance, refresh sau TTL để bắt bản push từ nền tảng khác.
let _lawPairCache = null;
let _lawPairLoadedAt = 0;
const LAW_PAIR_TTL_MS = 10 * 60 * 1000; // 10 phút

async function getObjectLawPair() {
  if (_lawPairCache && Date.now() - _lawPairLoadedAt < LAW_PAIR_TTL_MS) {
    return _lawPairCache;
  }
  const client = await getMongo();
  const rows = await client
    .db("LawMachine")
    .collection("LawSearchDescription")
    .find({}, { projection: { _id: 1, "info.lawNameDisplay": 1, "info.lawDescription": 1 } })
    .toArray();
  const map = {};
  for (const r of rows) {
    const info = r.info || {};
    const lawNameDisplay = info.lawNameDisplay || "";
    const lawDescription = info.lawDescription || "";
    if (lawNameDisplay.match(/Luật/gim)) {
      map[lawNameDisplay.toLowerCase().replace(/( và| của|,|&)/gim, "")] = r._id;
    }
    map[r._id] = lawDescription;
  }
  _lawPairCache = map;
  _lawPairLoadedAt = Date.now();
  console.log(`ObjectLawPair dựng từ LawSearchDescription: ${rows.length} mục`);
  return map;
}

function sendErr(res, err, code = 500) {
  logger.error(err);
  res.status(code).json({ success: false, error: err?.message || String(err) });
}

// ─── GET /check ────────────────────────────────────────────────────────────────
exports.check = onRequest({ cors: true, timeoutSeconds: 60 }, async (req, res) => {
  try {
    const url = req.query.url;
    if (!url) return res.status(400).json({ success: false, error: "Thiếu ?url=" });
    const content = await scrape.scrapeList(String(url));

    // Dedup: ẩn các văn bản đã có trong Mongo (đối chiếu key = _id trong LawSearchDescription).
    // Không để lỗi Mongo làm sập cả request -> báo dedupError để app biết.
    const keys = Object.keys(content);
    let filtered = content;
    let hidden = 0;
    let dedupError = null;
    if (keys.length) {
      try {
        const client = await getMongo();
        const rows = await client
          .db("LawMachine")
          .collection("LawSearchDescription")
          .find({ _id: { $in: keys } }, { projection: { _id: 1 } })
          .toArray();
        const have = new Set(rows.map((r) => r._id));
        filtered = {};
        for (const k of keys) if (!have.has(k)) filtered[k] = content[k];
        hidden = keys.length - Object.keys(filtered).length;
        console.log(`check dedup: total=${keys.length}, hidden=${hidden}, matched=${rows.length}`);
      } catch (e) {
        dedupError = e.message || String(e);
        console.error("check dedup lỗi (trả danh sách chưa lọc):", dedupError);
      }
    }

    res.json({ success: true, content: filtered, total: keys.length, hidden, dedupError, URL: url });
  } catch (err) {
    sendErr(res, err);
  }
});

// ─── GET /scrapeLaw ──────────────────────────────────────────────────────────────
exports.scrapeLaw = onRequest({ cors: true, timeoutSeconds: 60 }, async (req, res) => {
  try {
    const url = req.query.url;
    if (!url) return res.status(400).json({ success: false, error: "Thiếu ?url=" });
    const data = await scrape.scrapeDetail(String(url));

    // Tính sẵn lawDayActive (ngày hiệu lực) để màn sửa hiển thị & sửa được ngay —
    // không scrape trực tiếp được, phải suy từ nội dung + ngày ký.
    try {
      const daySign = String(data.lawDaySign || "").replace(/\s/g, "");
      const da = convert.getLawDayActive(data.content || "", daySign);
      data.lawDayActive = da instanceof Date && !isNaN(da) ? da.toISOString() : "";
    } catch {
      data.lawDayActive = "";
    }

    res.json({ success: true, data });
  } catch (err) {
    sendErr(res, err);
  }
});

// ─── GET /checkExists?id=... ────────────────────────────────────────────────────
// Dedup: kiểm tra lawNumberForPush đã có trong Mongo LawCollection chưa.
exports.checkExists = onRequest(
  { cors: true, timeoutSeconds: 30 },
  async (req, res) => {
    try {
      const id = req.query.id;
      if (!id) return res.status(400).json({ success: false, error: "Thiếu ?id=" });
      const client = await getMongo();
      const doc = await client
        .db("LawMachine")
        .collection("LawSearchDescription")
        .findOne({ _id: String(id) }, { projection: { _id: 1 } });
      res.json({ success: true, exists: !!doc, id });
    } catch (err) {
      sendErr(res, err);
    }
  },
);

// ─── POST /suggestByIds ──────────────────────────────────────────────────────────
// Tra 1 lượt tên (mô tả) cho danh sách lawId -> { map: { [lawId]: tên } }. Chỉ trả
// các id ĐÃ CÓ trong LawSearchDescription -> Detail5View bôi ĐẬM cái đã có (thay cho
// suggestMap local của lawMachine — lawRNTool không có cache file nên tra online).
exports.suggestByIds = onRequest(
  { cors: true, timeoutSeconds: 30 },
  async (req, res) => {
    try {
      const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : [];
      if (!ids.length) return res.json({ success: true, map: {} });
      const client = await getMongo();
      const rows = await client
        .db("LawMachine")
        .collection("LawSearchDescription")
        .find(
          { _id: { $in: ids } },
          { projection: { _id: 1, "info.lawDescription": 1, "info.lawNameDisplay": 1 } },
        )
        .toArray();
      const map = {};
      for (const r of rows) {
        const info = r.info || {};
        map[r._id] = info.lawDescription || info.lawNameDisplay || "";
      }
      res.json({ success: true, map });
    } catch (err) {
      sendErr(res, err);
    }
  },
);

// ─── POST /processLaw ────────────────────────────────────────────────────────────
// concurrency:1 vì convert.js dùng biến module-level mutable (không an toàn song song).
exports.processLaw = onRequest(
  { cors: true, concurrency: 1, memory: "512MiB", timeoutSeconds: 120 },
  async (req, res) => {
    try {
      const raw = req.body || {};
      const objectLawPair = await getObjectLawPair();
      const result = await pipeline.processLaw(raw, objectLawPair);
      res.json({ success: true, ...result });
    } catch (err) {
      sendErr(res, err);
    }
  },
);

// ─── POST /pushLaw ───────────────────────────────────────────────────────────────
// Body: { lawInfo, data, fullText, tables? }. Embed (Ollama remote) -> Mongo (metadata + ragdb.chunks).
exports.pushLaw = onRequest(
  {
    cors: true,
    concurrency: 1,
    memory: "1GiB",
    timeoutSeconds: 540,
  },
  async (req, res) => {
    try {
      const { lawInfo, data, fullText } = req.body || {};
      // chỉ các bảng còn được tham chiếu trong nội dung (xem lib/lawTables.js)
      const tables = pruneTables(req.body?.tables, data);
      if (!lawInfo || !data || !fullText) {
        return res.status(400).json({ success: false, error: "Thiếu lawInfo/data/fullText" });
      }
      // Thiếu thông tin cơ bản (người ký, chức vụ, số hiệu…) -> từ chối (lib/lawInfoCheck.js)
      const thieu = missingLawInfo(lawInfo);
      if (thieu.length) {
        return res.status(400).json({ success: false, error: `Thiếu thông tin: ${thieu.join("; ")}` });
      }

      // GIỮ date dạng CHUỖI ISO (khớp data hiện có, vd "2024-11-10T17:00:00.000Z").
      // Chỉ chuẩn hoá lại thành chuỗi ISO nếu lỡ nhận Date/khác kiểu.
      if (lawInfo.lawDaySign) lawInfo.lawDaySign = new Date(lawInfo.lawDaySign).toISOString();
      if (lawInfo.lawDayActive) lawInfo.lawDayActive = new Date(lawInfo.lawDayActive).toISOString();

      const lawNumberForPush = convert.createNameLawForPush(lawInfo);
      const force = req.body.force === true;

      // Đang có lần push khác embed dở (mỗi lúc chỉ 1) -> báo bận NGAY, trước khi xoá bản cũ
      // (ghi đè) hay ghi tiến trình, để không phá lần đang chạy. App đợi xong rồi bấm lại.
      if (convert.isProcessingLaws()) {
        return res.status(409).json({
          success: false,
          busy: true,
          lawNumberForPush,
          error: "Đang push một văn bản khác (đang embed), đợi xong rồi bấm Push lại.",
        });
      }

      // Dedup: đã tồn tại trong Mongo?
      const client = await getMongo();
      const dbm = client.db("LawMachine");
      const existing = await dbm
        .collection("LawSearchDescription")
        .findOne({ _id: lawNumberForPush }, { projection: { _id: 1 } });
      if (existing && !force) {
        return res.json({ success: false, duplicate: true, lawNumberForPush });
      }
      if (existing && force) {
        await removeExisting(dbm, lawNumberForPush); // ghi đè: xoá bản cũ trước
      }

      // Tiến trình cho app (GET /pushProgress?jobId=...). Không có jobId -> bỏ qua.
      const progress = makeProgressWriter(dbm, req.body.jobId, lawNumberForPush);

      // 1) Embed toàn bộ chunk (Worker law-embed — xem embedText trong convert.js)
      const law = { info: lawInfo, content: data };
      const chunks = await convert.processAllLaws(law, ({ done, total, failed }) =>
        progress.set({ stage: "embed", done, total, failed }),
      );
      if (!chunks || chunks.length === 0) {
        // Hiếm: lần khác chen vào giữa lúc kiểm tra ở trên và lúc bắt đầu embed.
        const error = convert.isProcessingLaws()
          ? "Đang push một văn bản khác (đang embed), đợi xong rồi bấm Push lại."
          : "Không tạo được chunk nào để embed";
        await progress.set({ stage: "error", error }, true);
        return res.status(500).json({ success: false, error });
      }

      // 2) Push chunks -> MongoDB ragdb.chunks (bắt lỗi riêng để lộ vì sao chunk không lên)
      await progress.set({ stage: "mongo" }, true);
      let chunksOk = false;
      let chunksError = null;
      try {
        chunksOk = await pushLawChunk(chunks);
      } catch (e) {
        chunksError = e.message || String(e);
        console.error("❌ pushLawChunk (Mongo ragdb) lỗi:", e);
      }

      // 3) Push -> MongoDB (3 collection: LawCollection, LawSearchContent, LawSearchDescription).
      //    LawSearchDescription cũng chính là nguồn của ObjectLawPair -> văn bản vừa push
      //    tự động được nhận diện là "luật liên quan" về sau, không cần bước ghi riêng
      //    (thay hẳn addJSONFile cũ). Cập nhật luôn cache in-memory nếu instance này đã nạp.
      const mongoOk = await pushMongo(lawInfo, data, stripTableMarks(fullText), lawNumberForPush, tables);
      // Cập nhật cache in-memory theo ĐÚNG cấu trúc 2 chiều của getObjectLawPair()
      // (khớp nextLawTool /api/getlawjson): tên -> số hiệu (chỉ luật), số hiệu -> mô tả.
      if (mongoOk && _lawPairCache) {
        const nameDisplay = lawInfo.lawNameDisplay || "";
        if (nameDisplay.match(/Luật/gim)) {
          _lawPairCache[nameDisplay.toLowerCase().replace(/( và| của|,|&)/gim, "")] = lawNumberForPush;
        }
        _lawPairCache[lawNumberForPush] = lawInfo.lawDescription || "";
      }

      await progress.set({ stage: "done" }, true);
      res.json({
        success: chunksOk && mongoOk,
        lawNumberForPush,
        chunks: chunks.length,
        chunksOk,
        chunksError,
        mongoOk,
      });
    } catch (err) {
      sendErr(res, err);
    }
  },
);

// ─── Tiến trình pushLaw ─────────────────────────────────────────────────────────
// pushLaw ghi tiến trình vào LawMachine.PushProgress (_id = jobId do app tạo); app
// hỏi GET /pushProgress mỗi giây để hiện "đã đẩy X / Y chunk". Ghi tối đa
// 1 lần/700ms (force=true: ghi ngay, dùng cho các mốc chuyển giai đoạn). Lỗi ghi
// tiến trình KHÔNG được làm hỏng việc push.
const VALID_JOB_ID = /^[A-Za-z0-9_-]{8,64}$/;
const PROGRESS_MIN_MS = 700;

function makeProgressWriter(dbm, jobId, lawId) {
  if (!VALID_JOB_ID.test(String(jobId || ""))) return { set: async () => {} };
  const col = dbm.collection("PushProgress");
  // Dọn bản ghi cũ hơn 1 ngày (fire-and-forget).
  col.deleteMany({ updatedAt: { $lt: new Date(Date.now() - 86400000) } }).catch(() => {});
  let state = { lawId, stage: "start", done: 0, total: 0, failed: 0 };
  let lastWrite = 0;
  let chain = Promise.resolve();
  return {
    set(fields, force = false) {
      state = { ...state, ...fields };
      const now = Date.now();
      if (!force && now - lastWrite < PROGRESS_MIN_MS) return chain;
      lastWrite = now;
      const snapshot = { ...state, updatedAt: new Date() };
      // Ghi tuần tự để bản cũ không đè bản mới.
      chain = chain
        .then(() => col.updateOne({ _id: jobId }, { $set: snapshot }, { upsert: true }))
        .catch((e) => console.warn("PushProgress:", e.message));
      return chain;
    },
  };
}

// GET /pushProgress?jobId=... -> { found, stage, done, total, failed, lawId, error? }
exports.pushProgress = onRequest({ cors: true, timeoutSeconds: 30 }, async (req, res) => {
  try {
    const jobId = String(req.query.jobId || "");
    if (!VALID_JOB_ID.test(jobId)) return res.status(400).json({ found: false, error: "jobId sai" });
    const client = await getMongo();
    const doc = await client.db("LawMachine").collection("PushProgress").findOne({ _id: jobId });
    if (!doc) return res.json({ found: false });
    const { _id, updatedAt, ...rest } = doc;
    res.json({ found: true, ...rest });
  } catch (err) {
    sendErr(res, err);
  }
});

// ─── Ghi chunk (embedding) vào MongoDB ragdb.chunks ───────────────────────────
// $vectorSearch cần `embedding` là MẢNG số thường (không phải kiểu vector đặc biệt
// như FieldValue.vector của Firestore). Upsert theo _id để push đè an toàn — khớp
// schema mà scripts/firestoreToMongo.mjs của nextLawTool đã dựng.
async function pushLawChunk(lawEmbedding) {
  if (!lawEmbedding || lawEmbedding.length === 0) return false;
  const client = await getRagMongo();
  const col = client.db(RAG_DB).collection(RAG_CHUNKS);
  const batchSize = 500;
  for (let i = 0; i < lawEmbedding.length; i += batchSize) {
    const ops = lawEmbedding.slice(i, i + batchSize).map((item) => {
      const _id = item._id ? String(item._id) : crypto.randomUUID();
      const { embedding, ...rest } = item;
      const doc = { ...rest, _id, ...(embedding ? { embedding } : {}) };
      return { replaceOne: { filter: { _id }, replacement: doc, upsert: true } };
    });
    await col.bulkWrite(ops, { ordered: false });
  }
  return true;
}

// Xoá bản cũ khi ghi đè (force): 3 collection metadata + chunks trên ragdb.
async function removeExisting(dbm, id) {
  await Promise.all([
    dbm.collection("LawCollection").deleteOne({ _id: id }),
    dbm.collection("LawSearchContent").deleteOne({ _id: id }),
    dbm.collection("LawSearchDescription").deleteOne({ _id: id }),
  ]);
  // ragdb.chunks lưu field lawId = lawNumberForPush
  const rag = await getRagMongo();
  await rag.db(RAG_DB).collection(RAG_CHUNKS).deleteMany({ lawId: id });
}

// ─── Mongo: port /api/push (3 thao tác) ─────────────────────────────────────────
async function pushMongo(lawInfo, dataLaw, fullText, id, tables) {
  const client = await getMongo();
  const dbm = client.db("LawMachine");

  // `tables` chỉ ghi khi văn bản có bảng (app cũ bỏ qua field này).
  await dbm.collection("LawCollection").insertOne({
    _id: id,
    info: lawInfo,
    content: dataLaw,
    ...(Array.isArray(tables) && tables.length ? { tables } : {}),
  });

  await dbm.collection("LawSearchContent").insertOne({
    _id: id,
    info: {
      lawNumber: lawInfo.lawNumber,
      lawDescription: lawInfo.lawDescription,
      lawNameDisplay: lawInfo.lawNameDisplay,
      lawDaySign: lawInfo.lawDaySign,
      lawDayActive: lawInfo.lawDayActive,
    },
    fullText,
  });

  await dbm.collection("LawSearchDescription").insertOne({
    _id: id,
    info: {
      lawDescription: lawInfo.lawDescription,
      lawNameDisplay: lawInfo.lawNameDisplay,
      lawDaySign: lawInfo.lawDaySign,
      lawDayActive: lawInfo.lawDayActive,
    },
  });

  return true;
}

// ─── GET /neuronUsage ───────────────────────────────────────────────────────────
// Mức dùng neuron Workers AI hôm nay (gói free 10.000/ngày, reset 00:00 UTC). Chuyển
// tiếp GET /v1/usage của Worker law-embed (cùng host với OLLAMA_EMBED_URL) kèm x-key,
// để app không phải giữ key.
exports.neuronUsage = onRequest({ cors: true, timeoutSeconds: 30 }, async (req, res) => {
  try {
    const embedUrl = process.env.OLLAMA_EMBED_URL || "";
    if (!/workers\.dev/.test(embedUrl)) {
      throw new Error("OLLAMA_EMBED_URL không trỏ tới Worker law-embed");
    }
    const r = await fetch(new URL("/v1/usage", embedUrl), {
      headers: { "x-key": process.env.OLLAMA_EMBED_KEY || "" },
      signal: AbortSignal.timeout(20000),
    });
    const text = await r.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error(`Worker HTTP ${r.status}: ${text.slice(0, 200)}`);
    }
    if (!r.ok) throw new Error(data?.error || `Worker HTTP ${r.status}`);
    res.json({ success: true, ...data });
  } catch (err) {
    sendErr(res, err);
  }
});

// ─── AppConfig (LawMachine.AppConfig) ────────────────────────────────────────────
// Cấu hình app đọc lúc khởi động (vd doc "update": forceUpdate, shouldUpdate,
// recommendedVersionAndroid/iOS — bản khuyến nghị do admin đặt, app chỉ đọc).
// Chỉ cho đụng ĐÚNG collection này — màn AppConfigScreen của RN sửa từng doc.
function appConfigCol(client) {
  return client.db("LawMachine").collection("AppConfig");
}

// GET /getAppConfig -> { docs: [{ _id, ...fields }] }
exports.getAppConfig = onRequest({ cors: true, timeoutSeconds: 30 }, async (req, res) => {
  try {
    const client = await getMongo();
    const docs = await appConfigCol(client).find({}).sort({ _id: 1 }).toArray();
    res.json({ success: true, docs });
  } catch (err) {
    sendErr(res, err);
  }
});

// POST /saveAppConfig { id, doc } -> ghi đè toàn bộ field của doc `id` (upsert).
// Client gửi nguyên doc (giữ kiểu boolean/number/object) -> field bị xoá trên app
// cũng mất trong Mongo. delete=true để xoá hẳn doc.
exports.saveAppConfig = onRequest({ cors: true, timeoutSeconds: 30 }, async (req, res) => {
  try {
    const { id, doc } = req.body || {};
    if (typeof id !== "string" || !id.trim()) {
      return res.status(400).json({ success: false, error: "Thiếu id" });
    }
    const col = appConfigCol(await getMongo());
    if (req.body.delete === true) {
      const r = await col.deleteOne({ _id: id });
      return res.json({ success: true, deleted: r.deletedCount });
    }
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
      return res.status(400).json({ success: false, error: "doc phải là object" });
    }
    const { _id, ...fields } = doc; // không cho đổi _id
    await col.replaceOne({ _id: id }, fields, { upsert: true });
    const saved = await col.findOne({ _id: id });
    res.json({ success: true, doc: saved });
  } catch (err) {
    sendErr(res, err);
  }
});

// ─── DefaultLaws (LawMachine.DefaultLaws) ───────────────────────────────────────
// Văn bản app lawMachine TỰ TẢI về máy ngay lần mở đầu tiên sau khi cài
// (lawMachine functions/getDefaultLaws). Doc: { _id: lawId, order, addedAt }.
// Màn DefaultLawsScreen của RN thêm / bớt / sắp thứ tự.
function defaultLawsCol(client) {
  return client.db("LawMachine").collection("DefaultLaws");
}

// GET /getDefaultLaws -> { docs: [{ _id, order, addedAt, info|null }] } theo order.
// info lấy từ LawSearchDescription; null = văn bản đã bị xoá khỏi DB (app bỏ qua).
exports.getDefaultLaws = onRequest({ cors: true, timeoutSeconds: 30 }, async (req, res) => {
  try {
    const client = await getMongo();
    const docs = await defaultLawsCol(client).find({}).sort({ order: 1, addedAt: 1 }).toArray();
    const infos = await client
      .db("LawMachine")
      .collection("LawSearchDescription")
      .find({ _id: { $in: docs.map((d) => d._id) } }, { projection: { info: 1 } })
      .toArray();
    const byId = new Map(infos.map((d) => [d._id, d.info || {}]));
    res.json({ success: true, docs: docs.map((d) => ({ ...d, info: byId.get(d._id) || null })) });
  } catch (err) {
    sendErr(res, err);
  }
});

// GET /searchLaws?q=... -> { items: [{ _id, info }] } (tối đa 30) để chọn văn bản
// thêm vào DefaultLaws: khớp số hiệu, tên hoặc trích yếu.
exports.searchLaws = onRequest({ cors: true, timeoutSeconds: 30 }, async (req, res) => {
  try {
    const q = String(req.query.q || "").trim();
    if (!q) return res.json({ success: true, items: [] });
    const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    const client = await getMongo();
    const items = await client
      .db("LawMachine")
      .collection("LawSearchDescription")
      .find(
        { $or: [{ _id: re }, { "info.lawNameDisplay": re }, { "info.lawDescription": re }] },
        { projection: { info: 1 } },
      )
      .sort({ "info.lawDaySign": -1 })
      .limit(30)
      .toArray();
    res.json({ success: true, items });
  } catch (err) {
    sendErr(res, err);
  }
});

// POST /saveDefaultLaws
//   { action: "add", id }      -> thêm cuối danh sách (văn bản phải có trong LawCollection)
//   { action: "remove", id }   -> bỏ khỏi danh sách
//   { action: "order", ids }   -> ghi lại order theo đúng thứ tự ids
exports.saveDefaultLaws = onRequest({ cors: true, timeoutSeconds: 30 }, async (req, res) => {
  try {
    const { action, id, ids } = req.body || {};
    const client = await getMongo();
    const col = defaultLawsCol(client);

    if (action === "add") {
      if (typeof id !== "string" || !id.trim()) {
        return res.status(400).json({ success: false, error: "Thiếu id" });
      }
      const exists = await client
        .db("LawMachine")
        .collection("LawCollection")
        .findOne({ _id: id }, { projection: { _id: 1 } });
      if (!exists) {
        return res.status(404).json({ success: false, error: `Không có văn bản "${id}" trong LawCollection` });
      }
      const last = await col.find({}).sort({ order: -1 }).limit(1).toArray();
      const order = last.length ? (last[0].order || 0) + 1 : 1;
      const r = await col.updateOne(
        { _id: id },
        { $setOnInsert: { order, addedAt: new Date() } },
        { upsert: true },
      );
      return res.json({ success: true, added: r.upsertedCount });
    }

    if (action === "remove") {
      if (typeof id !== "string" || !id) {
        return res.status(400).json({ success: false, error: "Thiếu id" });
      }
      const r = await col.deleteOne({ _id: id });
      return res.json({ success: true, deleted: r.deletedCount });
    }

    if (action === "order") {
      if (!Array.isArray(ids) || ids.some((x) => typeof x !== "string")) {
        return res.status(400).json({ success: false, error: "ids phải là mảng chuỗi" });
      }
      if (ids.length) {
        await col.bulkWrite(
          ids.map((x, i) => ({ updateOne: { filter: { _id: x }, update: { $set: { order: i + 1 } } } })),
        );
      }
      return res.json({ success: true });
    }

    res.status(400).json({ success: false, error: "action phải là add | remove | order" });
  } catch (err) {
    sendErr(res, err);
  }
});
