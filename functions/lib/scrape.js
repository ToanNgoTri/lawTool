// ─── Scrape luatvietnam.vn bằng fetch + cheerio (thay cho puppeteer) ───────────
// Đã kiểm chứng: cả trang danh sách lẫn trang chi tiết đều render sẵn HTML tĩnh,
// không cần JS/đăng nhập. Xem nextLawTool/app/api/{check,url}/route.js là bản gốc.

const cheerio = require("cheerio");
const { normalizeLawKey } = require("./normalize");
const { extractContentTables } = require("./lawTables");
const { planAppendixBlocks, readAppendix } = require("./lawAppendix");
const { removeFootnotes } = require("./lawFootnotes");

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/124.0 Safari/537.36";

async function fetchHtml(url) {
  const res = await fetch(url, {
    headers: { "User-Agent": UA, Referer: "https://luatvietnam.vn/" },
  });
  if (!res.ok) throw new Error(`Fetch ${res.status} ${res.statusText} cho ${url}`);
  return res.text();
}

// Mô phỏng element.innerText của trình duyệt cho 1 phần tử cheerio:
//  - bỏ các span nhiễu "Đang theo dõi" (span.bg-theo-doi) và .bg_phantich
//  - chèn "\n" ở ranh giới các thẻ block (p, div, br, tr, li, h1..h6)
//  - gộp khoảng trắng / xuống dòng thừa (kể cả non-breaking space U+00A0)
function innerText($, node) {
  const $c = $(node).clone();
  $c.find(".bg-theo-doi, .bg_phantich, script, style").remove();
  $c.find("br").replaceWith("\n");
  $c.find("p, div, tr, li, h1, h2, h3, h4, h5, h6").each((_, el) => {
    $(el).append("\n");
  });
  return $c
    .text()
    .replace(/ /g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

// Text 1 ô bảng (.div-table) — không cần xuống dòng, gộp trắng.
function cellText($, node) {
  const $c = $(node).clone();
  $c.find(".bg-theo-doi, .bg_phantich, script, style").remove();
  return $c.text().replace(/ /g, " ").replace(/\s+/g, " ").trim();
}

// ─── /api/check: quét trang danh sách -> { "tên/số hiệu": href } ───────────────
// Tương đương route check gốc: lấy .doc-title a, rút số hiệu từ innerText.
function parseList(html) {
  const $ = cheerio.load(html);
  const content = {};
  $(".doc-title a").each((_, a) => {
    const text = $(a).text().replace(/\s+/g, " ").trim();
    let href = $(a).attr("href") || "";
    if (href && !/^https?:/i.test(href)) href = "https://luatvietnam.vn" + href;

    // Bỏ qua Dự thảo (chưa ký/ban hành -> không có người ký, không push được).
    if (/^dự thảo/i.test(text) || /du-thao/i.test(href)) return;

    let key = text;
    const t = text.replace(":", "");
    const m1 = t.match(/((?<= )\d*\/\D+\-[^\s,.:"';{}”)]+)(?=\b)/);
    const year = t.match(/20\d{2}/);
    const m2 = t.match(/(\d+\/\d*\/\S+\-?[^ :"';{}”)]+)(?=\b)/);
    // Tiêu đề có thể nhắc cả số hiệu văn bản khác ("Thông tư 14/2026/TT-BNG bãi bỏ
    // Thông tư liên ngành 1665/TTLN-NG-…"): số của chính nó luôn đứng TRƯỚC.
    if (m1 && year && !(m2 && m2.index < m1.index)) key = `${m1[0]}(${year[0]})`;
    else if (m2) key = m2[0];
    // Chuẩn hoá homoglyph (Cyrillic -> Latin) để khớp _id lúc dedup ở /check.
    content[normalizeLawKey(key)] = href;
  });
  return content;
}

// ─── /api/url: quét trang chi tiết 1 văn bản -> các trường thô ─────────────────
// Cấu trúc tĩnh: .div-table (bảng thông tin), .the-document-body > .docitem-*
// (bản puppeteer thấy .noidungtracuu do JS đổi tên lúc runtime).
function parseDetail(html) {
  const $ = cheerio.load(html);

  // Có 2 .the-document-body: bản ".doc-summary" (tóm tắt) và thân thật.
  // Phải lấy thân thật (không phải doc-summary), nếu không sẽ trượt hết docitem.
  let body = $(".the-document-body").not(".doc-summary").first();
  if (!body.length) body = $(".the-document-body").first();

  // Chú thích VBHN (số <sup> + đoạn "Điểm này được sửa đổi…"): xoá trước mọi
  // bước đọc text (lib/lawFootnotes.js).
  removeFootnotes($, body);

  // Văn bản luatvietnam.vn CHƯA làm xong -> processLaw/LawScreen cảnh báo, không nên push.
  const dangCapNhat = readUpdatingNotice($, body);

  // Phụ lục sau chữ ký (lib/lawAppendix.js): chia khối + XOÁ khối quốc hiệu khỏi DOM —
  // phải TRƯỚC khi tách bảng để bảng tiêu đề (quốc hiệu) không bị lấy làm bảng.
  const appendixPlan = planAppendixBlocks($, body, innerText);

  // Bảng trong nội dung: thay bằng các dòng text có tiền tố + lấy cấu trúc riêng
  // (xem lib/lawTables.js). Phải chạy TRƯỚC khi đọc innerText bên dưới.
  const tables = extractContentTables($, body, innerText);
  const appendix = readAppendix($, appendixPlan.sections, innerText);
  // Tên mọi phụ lục thấy trên trang (cả phụ lục biểu mẫu) -> processLaw dò phụ
  // lục nội dung có nhắc mà trang chưa đăng (findMissingAppendix).
  const appendixSeen = { titles: appendixPlan.seen, hadForms: appendixPlan.hadForms };

  // Nội dung: lấy MỌI docitem trước docitem-9 (khối "Nơi nhận") -> mọi thứ sau
  // docitem-9 (phụ lục) bị loại, giống :not(.docitem-9 ~ div) gốc.
  //
  // KHÔNG dùng allowlist cố định (docitem-1,2,5,11,12): luatvietnam.vn đánh số
  // class docitem-N khác nhau tuỳ văn bản — thân điều luật có thể nằm ở
  // docitem-22/24/25... nên allowlist sẽ rớt hết nội dung (chỉ còn tiêu đề Điều).
  // Thay vào đó loại các khối metadata đã lấy ở nơi khác / không thuộc nội dung:
  //   docitem-8  = header (cơ quan ban hành + số hiệu + quốc hiệu)
  //   docitem-13 = tiêu đề loại văn bản (VD "THÔNG TƯ ...")
  //   docitem-14/15 = "Căn cứ..." / "Theo đề nghị..." -> đã gộp vào lawRelated
  const nonContentClasses = ["docitem-8", "docitem-13", "docitem-14", "docitem-15"];
  const parts = [];
  let reachedRoleSign = false;
  // Khối chữ ký đôi khi bị gắn class docitem-8 (class của phần đầu/quốc hiệu) thay vì
  // docitem-9, vd Luật 59/2026/QH16: "…thông qua ngày… CHỦ TỊCH QUỐC HỘI / Trần Thanh Mẫn".
  // docitem-8 nằm SAU nội dung -> coi như docitem-9, không thì mất chức vụ người ký.
  let lateSignEl = null;
  body.children().each((_, el) => {
    const cls = $(el).attr("class") || "";
    if (!reachedRoleSign && parts.length && /\bdocitem-8\b/.test(cls)) lateSignEl = el;
    if (/\bdocitem-9\b/.test(cls) || el === appendixPlan.startEl || lateSignEl) reachedRoleSign = true;
    if (reachedRoleSign) return;
    if (!nonContentClasses.some((c) => new RegExp(`\\b${c}\\b`).test(cls))) {
      const t = innerText($, el);
      if (t) parts.push(t);
    }
  });
  let content = parts.join("\n").replace(/\n{2,}/g, "\n").trim();

  // Fallback: không tách được docitem -> lấy cả .the-document-body
  if (!content) content = innerText($, body);

  // lawRelated = docitem-14 + docitem-15 (phần "Căn cứ...")
  let lawRelated = "";
  const d14 = body.children(".docitem-14").first();
  const d15 = body.children(".docitem-15").first();
  if (d14.length) lawRelated += innerText($, d14);
  if (d15.length) lawRelated += "\n" + innerText($, d15);
  lawRelated = lawRelated.replace(/_+/g, "").replace(/\n+/g, "\n").trim();

  // roleSign = docitem-9 ("Nơi nhận:")
  let roleSign = "";
  const d9 = body.children(".docitem-9").first();
  if (d9.length) roleSign = innerText($, d9);
  else if (lateSignEl) roleSign = innerText($, lateSignEl);

  // ─── Bảng thông tin (.div-table) — chỉ số hàng khớp y hệt bản gốc ───────────
  const table = $(".div-table").first();
  const cell = (tr, td) =>
    cellText($, table.find(`tr:nth-child(${tr}) td:nth-child(${td})`).first());

  // Đọc ô theo NHÃN (ô ngay sau ô "Người ký:", "Số hiệu:"…), không theo chỉ số:
  // bảng VBHN khác bảng thường và đã đổi bố cục (12/2026 "Người ký" sang hàng 5,
  // ô (3,4) cũ thành "Ngày đăng công báo" -> nameSign = "Đang cập nhật", kéo theo
  // roleSign rỗng vì getRoleSign tìm chức vụ ngay trên tên người ký). Không thấy
  // nhãn thì mới dùng chỉ số cũ.
  const byLabel = (re) => {
    let val = null;
    table.find("td").each((_, td) => {
      if (val !== null) return;
      const label = $(td).clone().children().remove().end().text().replace(/\s+/g, " ").trim();
      if (re.test(label)) {
        const next = $(td).next("td");
        if (next.length) val = cellText($, next);
      }
    });
    return val;
  };
  const pick = (re, tr, td) => {
    const v = byLabel(re);
    return v !== null && v !== "" ? v : cell(tr, td);
  };

  const isVBHN = /VBHN/.test(table.text());
  let lawNumber;
  let unitPublish;
  let lawKind;
  let nameSign;
  let lawDaySign;

  if (isVBHN) {
    lawNumber = pick(/^Số hiệu:?$/i, 1, 2);
    unitPublish = pick(/^Cơ quan (hợp nhất|ban hành):?$/i, 2, 4);
    lawKind = pick(/^Loại văn bản:?$/i, 2, 2);
    nameSign = pick(/^Người ký:?$/i, 5, 2);
    lawDaySign = pick(/^Ngày (ký xác thực|ban hành):?/i, 1, 4);
  } else {
    lawNumber = pick(/^Số hiệu:?$/i, 2, 2);
    unitPublish = pick(/^Cơ quan ban hành:?$/i, 1, 2);
    lawKind = pick(/^Loại văn bản:?$/i, 3, 2);
    nameSign = pick(/^Người ký:?$/i, 3, 4);
    lawDaySign = pick(/^Ngày ban hành:?/i, 5, 2);
  }
  // Trang chưa cập nhật người ký -> để trống cho lawInfoCheck chặn push, không
  // lưu chữ "Đang cập nhật" làm tên người ký.
  if (/^đang cập nhật$/i.test(nameSign)) nameSign = "";
  lawNumber = lawNumber.replace(/(^ | $)/g, "");
  if (/^\d\//.test(lawNumber)) lawNumber = "0" + lawNumber;

  const lawDescription = cell(4, 2).replace(/Sửa đổi/, "sửa đổi");

  return {
    content,
    lawNumber,
    unitPublish,
    lawKind,
    nameSign,
    lawDaySign,
    lawDescription,
    lawRelated,
    roleSign,
    tables,
    appendix,
    appendixSeen,
    dangCapNhat,
  };
}

// ─── Văn bản chưa hoàn thành ────────────────────────────────────────────────────
// luatvietnam.vn đăng văn bản mới theo 2 bước, giữa chừng có 2 dạng (gặp 12/2026):
//  - "word": có chữ (đọc từ PDF) nhưng chưa dựng xong bản Word — trang có
//    p.notice-updating-word "LuatVietnam đang cập nhật nội dung bản Word của văn bản…",
//    thân KHÔNG có class docitem-* (vd 205/2026/TT-BQP) -> tách Điều/chữ ký/phụ lục dễ sai
//  - "noi-dung": chưa có nội dung, chỉ "Văn bản này đang cập nhật nội dung. Mời quý
//    khách xem nội dung văn bản dưới dạng file PDF." (vd 74/2026/TT-BNNMT)
// Push lúc này thì văn bản lên dở dang, và lần quét sau bị bỏ qua vì đã có.
// Đọc xong thì XOÁ câu thông báo khỏi DOM để nó không lọt vào content.
const UPDATING_RE = /đang cập nhật nội dung/iu;

function readUpdatingNotice($, body) {
  const word = body.find(".notice-updating-word");
  if (word.length) {
    const thongBao = word.first().text().replace(/\s+/g, " ").trim();
    word.remove();
    return { kieu: "word", thongBao };
  }
  let thongBao = "";
  body.find("p, div").each((_, el) => {
    if ($(el).children("p, div").length) return; // lấy đúng thẻ lá chứa câu
    const t = $(el).text().replace(/\s+/g, " ").trim();
    if (UPDATING_RE.test(t) && t.length < 300) {
      thongBao = thongBao || t;
      $(el).remove();
    }
  });
  return thongBao ? { kieu: "noi-dung", thongBao } : null;
}

// luatvietnam.vn (bản 09/2026) đổi cách hiểu các tham số lọc dạng id: trước đây
// `OrganIds=0` / `FieldIds=0` / `SignerIds=0` nghĩa là "tất cả", nay bị coi là id
// thật -> không khớp gì -> trang trả "Có 0 văn bản". URL do chính trang sinh ra
// (và các preset cũ) vẫn kèm `=0`, nên phải bỏ đi trước khi fetch.
//
// Ngoài ra, khi lọc NHIỀU giá trị cho cùng 1 tham số, trang chỉ đọc giá trị ĐẦU
// TIÊN nếu tham số bị lặp (`DocTypeIds=58&DocTypeIds=10` -> chỉ ra Bộ luật);
// muốn cộng dồn phải gộp bằng dấu phẩy (`DocTypeIds=58,10`). Chính form của
// luatvietnam.vn lại sinh ra dạng lặp, nên phải gộp lại trước khi fetch.
const ID_FILTER_PARAMS = [
  "OrganIds",
  "FieldIds",
  "SignerIds",
  "DocTypeIds",
  "DocGroupIds",
  "EffectStatusIds",
];

function sanitizeListUrl(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return url; // không phải URL hợp lệ -> để fetchHtml báo lỗi như cũ
  }
  const p = u.searchParams;
  for (const key of ID_FILTER_PARAMS) {
    if (!p.has(key)) continue;
    const kept = p
      .getAll(key)
      .flatMap((v) => v.split(","))
      .map((v) => v.trim())
      .filter((v) => v && v !== "0");
    p.delete(key);
    if (kept.length) p.set(key, kept.join(","));
  }
  u.search = p.toString();
  return u.toString();
}

// Tiêu đề ghi số hiệu thiếu phần đuôi ("Văn bản hợp nhất 218/2026 VBHN Luật Bình đẳng
// giới") -> key là cả câu, không khớp _id trong Mongo nên văn bản đã có vẫn hiện.
// Mở trang chi tiết lấy số hiệu đầy đủ; hiếm gặp nên giới hạn số trang mỗi lần quét.
const INCOMPLETE_NUMBER = /\s\d+\/\d{4}(\s|$)/;
const MAX_RESOLVE = 10;

async function resolveIncompleteKeys(content) {
  const odd = Object.keys(content)
    .filter((k) => /\s/.test(k) && INCOMPLETE_NUMBER.test(k))
    .slice(0, MAX_RESOLVE);
  if (!odd.length) return content;
  const found = {};
  await Promise.all(
    odd.map(async (k) => {
      try {
        const n = normalizeLawKey((await scrapeDetail(content[k])).lawNumber.replace(/\s/g, ""));
        if (/^\d+\/\d{4}\/\S+$/.test(n)) found[k] = n;
      } catch {
        // không đọc được trang chi tiết -> giữ key cũ, văn bản vẫn hiện
      }
    }),
  );
  // Dựng lại để giữ nguyên thứ tự danh sách.
  return Object.fromEntries(Object.entries(content).map(([k, v]) => [found[k] || k, v]));
}

async function scrapeList(url) {
  return resolveIncompleteKeys(parseList(await fetchHtml(sanitizeListUrl(url))));
}

async function scrapeDetail(url) {
  return parseDetail(await fetchHtml(url));
}

module.exports = {
  resolveIncompleteKeys,
  scrapeList,
  scrapeDetail,
  parseList,
  parseDetail,
  fetchHtml,
  sanitizeListUrl,
};
