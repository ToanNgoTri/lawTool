// ─── Ngày hiệu lực (lawDayActive) ─────────────────────────────────────────────
// Lấy hiệu lực TỔNG THỂ của văn bản: câu "<Loại văn bản> này có hiệu lực …" ĐẦU
// TIÊN có nêu được ngày, chỉ đọc phần trước "trừ / riêng / ngoại trừ…".
//
//   "Luật này có hiệu lực thi hành từ ngày 01 tháng 7 năm 2026, trừ quy định tại
//    Điều 10 có hiệu lực từ ngày 01 tháng 01 năm 2027."          -> 01/07/2026
//   "Nghị định này có hiệu lực thi hành sau 45 ngày kể từ ngày ký." -> ký + 45
//   "Quyết định này có hiệu lực kể từ ngày ký ban hành."            -> ngày ký
//
// Bỏ qua:
//  - lời văn của văn bản BỊ sửa trong ngoặc kép “…” (văn bản sửa đổi);
//  - câu nói về 1 phần văn bản: "Điều 10 của Luật này có hiệu lực…", "Quy định
//    tại Chương II Luật này có hiệu lực…", "khoản 3 Điều 5 Luật này có hiệu lực…";
//  - câu không nêu ngày: "Kể từ ngày Luật này có hiệu lực thi hành, …".
// Bản cũ lấy KẾT QUẢ CUỐI CÙNG của regex -> hay ra ngày của phần "trừ …".

const DOC_TYPES = [
  "bộ luật",
  "luật",
  "hiến pháp",
  "pháp lệnh",
  "lệnh",
  "nghị quyết liên tịch",
  "nghị quyết",
  "nghị định",
  "thông tư liên tịch",
  "thông tư",
  "quyết định",
  "chỉ thị",
  "quy chuẩn kỹ thuật quốc gia",
  "quy chuẩn kỹ thuật",
  "quy chuẩn",
  "tiêu chuẩn",
  "quy chế",
  "quy định",
  "định mức",
  "hướng dẫn",
  "kế hoạch",
  "văn bản",
  "báo cáo",
];

// "<loại> (liên tịch)? này … có hiệu lực" — giữa "này" và "có hiệu lực" tối đa 100
// ký tự không xuống dòng / chấm câu (vd "Luật này và Luật X có hiệu lực").
const STATEMENT_RE = new RegExp(
  `(^|[^\\p{L}])(${DOC_TYPES.join("|")})(\\s+liên\\s+tịch)?(\\s+này)?([^\\n.;]{0,100}?)có\\s+hiệu\\s+lực`,
  "giu",
);

// phần trước chủ ngữ cho thấy câu nói về 1 bộ phận văn bản
const PART_PREFIX_RE =
  /(của|tại|theo|thuộc|trong|điều\s+\d+[a-zđ]*|khoản\s+\d+[a-zđ]*|điểm\s+[a-zđ]|chương\s+[ivxlc\d]+|mục\s+[ivxlc\d]+|phần\s+(thứ\s+\S+|[ivxlc\d]+)|phụ\s+lục\s+[ivxlc\d]*)\s*$/iu;

// điểm cắt: phần sau là ngoại lệ
// (cả phần "thay thế / bãi bỏ Thông tư số … ngày 17/6/2009" phía sau)
const EXCEPTION_RE = /[,;]?\s*(trừ|ngoại\s+trừ|riêng|đối\s+với|còn|nhưng|tuy\s+nhiên|thay\s+thế|bãi\s+bỏ)\s/iu;

// "ngày tháng 17 tháng 7 năm 2024" (gõ thừa chữ "tháng") vẫn đọc được
const VN_DATE_RE = /ngày\s*(?:tháng\s*)?(\d{1,2})\s*tháng\s*(\d{1,2})\s*năm\s*(\d{4})/iu;
const NUM_DATE_RE = /(?<!\d)(\d{1,2})\s*[/.-]\s*(\d{1,2})\s*[/.-]\s*(\d{4})(?!\d)/u;
const AFTER_DAYS_RE = /sau\s+(\d+|[\p{L}\s]+?)\s+(ngày|tháng|năm)/iu;
const SIGN_DAY_RE =
  /(từ|kể\s+từ|tính\s+từ)?\s*(ngày|thời\s+điểm)\s+(?:được\s+)?(ký|kí|ban\s+hành|thông\s+qua|công\s+bố|đăng\s+công\s+báo)/iu;

// "kể từ ngày Nghị định số 25/2010/NĐ-CP có hiệu lực" — hiệu lực theo văn bản khác
const OTHER_DOC_REF_RE =
  /^\s*(thi\s+hành\s*|áp\s+dụng\s*)?(kể\s+)?từ\s+ngày\s+(các\s+)?(luật|bộ\s+luật|nghị\s+định|nghị\s+quyết|thông\s+tư|quyết\s+định|pháp\s+lệnh|văn\s+bản)/iu;
// "kể từ ngày  tháng  năm 2013" / "ngày …/…/2013"
const BLANK_DATE_RE = /ngày\s*(tháng|[.…]{2,}|\/)/iu;
// chỉ có tháng/năm: "kể từ kỳ khai thuế tháng 7 năm 2010" -> ngày 01
const MONTH_ONLY_RE = /tháng\s*(\d{1,2})\s*(?:năm|\/)\s*(\d{4})/iu;

// số đọc bằng chữ: "bốn mươi lăm" = 45, "mười lăm" = 15, "sáu" = 6
const DIGITS = { không: 0, một: 1, mốt: 1, hai: 2, ba: 3, bốn: 4, tư: 4, năm: 5, lăm: 5, sáu: 6, bảy: 7, tám: 8, chín: 9 };
function wordsToNumber(str) {
  const s = String(str).trim().toLowerCase();
  if (/^\d+$/.test(s)) return parseInt(s, 10);
  const w = s.split(/\s+/);
  let total = 0;
  let cur = null;
  for (const x of w) {
    if (x === "mươi") cur = (cur == null ? 1 : cur) * 10;
    else if (x === "mười") cur = 10;
    else if (x === "trăm") {
      total += (cur == null ? 1 : cur) * 100;
      cur = null;
    } else if (x in DIGITS) cur = (cur != null && cur % 10 === 0 && cur > 0 ? cur : cur == null ? 0 : cur * 10) + DIGITS[x];
    else return null;
  }
  const n = total + (cur || 0);
  return n > 0 ? n : null;
}

function mkDate(d, m, y) {
  d = Number(d);
  m = Number(m);
  y = Number(y);
  if (!(d >= 1 && d <= 31 && m >= 1 && m <= 12 && y >= 1900 && y <= 2200)) return null;
  // "31 tháng 6" (sai lịch) -> 01/7 như bản cũ (Date tự tràn)
  return new Date(y, m - 1, d);
}

// ngày ký + N ngày / tháng / năm
function signDate(daySign, plus, unit) {
  const p = String(daySign || "").split("/");
  if (p.length !== 3) return null;
  const date = mkDate(p[0], p[1], p[2]);
  if (!date) return null;
  const n = plus || 0;
  if (/tháng/i.test(unit || "")) date.setMonth(date.getMonth() + n);
  else if (/năm/i.test(unit || "")) date.setFullYear(date.getFullYear() + n);
  else date.setDate(date.getDate() + n);
  return date;
}

// đọc ngày trong phần câu NGAY SAU "có hiệu lực" (đã cắt ngoại lệ)
function dateFromClause(clause, daySign) {
  const cands = [];
  const after = clause.match(AFTER_DAYS_RE);
  const afterN = after && wordsToNumber(after[1]);
  if (afterN) cands.push({ at: after.index, get: () => signDate(daySign, afterN, after[2]) });
  const vn = clause.match(VN_DATE_RE);
  if (vn) cands.push({ at: vn.index, get: () => mkDate(vn[1], vn[2], vn[3]) });
  const num = clause.match(NUM_DATE_RE);
  if (num) cands.push({ at: num.index, get: () => mkDate(num[1], num[2], num[3]) });
  const sign = clause.match(SIGN_DAY_RE);
  // "sau 45 ngày kể từ ngày ký" -> AFTER_DAYS đứng trước, thắng
  if (sign) cands.push({ at: sign.index, get: () => signDate(daySign, 0) });
  const mo = clause.match(MONTH_ONLY_RE);
  // "ngày 1 tháng 7 năm 2010" bắt đầu sớm hơn nên vẫn thắng
  if (mo) cands.push({ at: mo.index + 0.5, get: () => mkDate(1, mo[1], mo[2]) });
  cands.sort((a, b) => a.at - b.at);
  for (const c of cands) {
    const d = c.get();
    if (d) return d;
  }
  return null;
}

// Trong đoạn trích văn bản bị sửa mở bằng ngoặc thẳng ("Điều 15 … như sau:
// ⏎ "Điều 15. Hiệu lực thi hành ⏎ Thông tư này có hiệu lực…"): dấu " gần nhất
// phía trước là dấu MỞ (sau ":" / đầu dòng) và cách không quá 5000 ký tự.
// Không đếm chẵn/lẻ cả văn bản: text hay sót thuộc tính HTML (data-title="…").
function inStraightQuote(text, at) {
  const q = Math.max(text.lastIndexOf('"', at), text.lastIndexOf("\u201c", at));
  if (q === -1 || at - q > 5000) return false;
  // dấu mở phải đứng ngay trước chữ/số ("Điều 15…", "1. …"); `">Bổ sung` là rác HTML
  if (!/^["\u201c]\s?[\p{L}\d]/u.test(text.slice(q, q + 3))) return false;
  // đã đóng trước vị trí đang xét — dấu đóng thực tế rất lộn xộn: ” ’’ '' "
  if (/["”’']/.test(text.slice(q + 1, at))) return false;
  // không đóng mà đã sang Điều mới của chính văn bản ("…như sau: ⏎ "1. … ⏎ Điều 2.
  // Hiệu lực thi hành ⏎ Thông tư này có hiệu lực…") -> hết trích dẫn
  if (/\n\s*(Điều|Ðiều)\s+\d/u.test(text.slice(q + 1, at))) return false;
  return /(^|[:\n])\s*$/.test(text.slice(Math.max(0, q - 20), q));
}

// -> [{ clause, part }]: part = câu nói về 1 bộ phận ("Khoản 1 Điều 1 Thông tư này
// có hiệu lực…") — chỉ dùng khi không có câu tổng thể nào.
function findStatements(text, requireNay) {
  const out = [];
  STATEMENT_RE.lastIndex = 0;
  let m;
  while ((m = STATEMENT_RE.exec(text))) {
    const hasNay = !!m[4];
    if (requireNay && !hasNay) continue;
    const subjStart = m.index + m[1].length;
    if (inStraightQuote(text, subjStart)) continue;
    // phần câu trước chủ ngữ (từ đầu dòng / dấu câu gần nhất)
    const before = text.slice(Math.max(0, subjStart - 120), subjStart);
    const sentence = before.split(/[\n.;:]/).pop();
    // "Kể từ ngày Luật này có hiệu lực…", "trước ngày Luật này có hiệu lực…"
    if (/(ngày|khi|lúc|thời\s+điểm)\s*$/iu.test(sentence)) continue;
    // nói về 1 bộ phận: "Điều 10 của Luật này…", "… này tại Điều 5 có hiệu lực"
    // phần chen giữa chủ ngữ và "có hiệu lực" thuộc câu khác: "Quy định này áp dụng
    // … kể từ ngày Nghị định này có hiệu lực" (chủ ngữ thật nằm sau "ngày")
    if (/(ngày|khi|lúc|thời\s+điểm)\s+(\S+\s+){0,4}này\s*$/iu.test(m[5] || "")) continue;
    const part = PART_PREFIX_RE.test(sentence) || /(điều|khoản|điểm|chương)\s+\d/iu.test(m[5] || "");
    const end = m.index + m[0].length;
    let clause = text.slice(end, end + 200).split(/\n|\.\s|;/)[0];
    const ex = clause.match(EXCEPTION_RE);
    if (ex) clause = clause.slice(0, ex.index);
    // câu QUYẾT ĐỊNH hiệu lực: ngay sau "có hiệu lực (thi hành)" là "từ / kể từ /
    // sau / vào / ngày…" (khác "có hiệu lực, các cơ quan…" / "có hiệu lực pháp lý")
    const decisive = /^\s*(thi\s+hành\s*|áp\s+dụng\s*)?(chung\s*)?,?\s*(kể\s+từ|tính\s+từ|từ|sau|vào|ngày|cho\s+đến|đến)(?=\s|$)/iu.test(
      clause,
    );
    out.push({ clause, part, decisive, ctx: text.slice(Math.max(0, subjStart - 80), end + 80) });
  }
  return out;
}

function prepare(text) {
  return String(text || "")
    .normalize("NFC")
    .replace(/ /g, " ")
    // lời văn bản bị sửa trong ngoặc kép “…” (có thể nhiều dòng), cả kiểu mở “
    // đóng " (gặp ở văn bản đính chính)
    .replace(/“[^“”"]*["”]/g, " ")
    // text dính liền (fullText cũ / trang không xuống dòng): "Hiệu lực thi
    // hànhThông tư này…", "năm 2020.Điều 27" -> tách ra cho dễ nhận chủ ngữ
    .replace(/(\p{Ll})(\p{Lu})/gu, "$1\n$2")
    .replace(/([.;:])(\p{Lu})/gu, "$1\n$2");
}

function getLawDayActive(text, daySign) {
  const t = prepare(text);
  // 1) câu tổng thể "<Loại> này có hiệu lực từ/sau/kể từ…" ĐẦU TIÊN quyết định:
  //    đọc được ngày thì lấy, không đọc được (ngày bỏ trống "ngày  tháng  năm
  //    2013", "kể từ ngày Nghị định số 25/2010/NĐ-CP có hiệu lực") -> null để
  //    người dùng tự nhập, KHÔNG đi đoán ở câu khác (hay ra ngày của văn bản khác).
  // 2) không có câu như vậy: câu tổng thể khác có "này"; 3) không có "này".
  for (const requireNay of [true, false]) {
    const list = findStatements(t, requireNay).filter((s) => !s.part);
    const first = list.find((s) => s.decisive);
    if (first) {
      const d = dateFromClause(first.clause, daySign);
      // hiệu lực theo văn bản KHÁC ("kể từ ngày Nghị định số 20/2019/NĐ-CP ngày 21
      // tháng 02 năm 2019 … có hiệu lực") / ngày bỏ trống -> không đoán
      if (OTHER_DOC_REF_RE.test(first.clause)) return null;
      if (d) return d;
      if (BLANK_DATE_RE.test(first.clause)) return null;
      // câu quyết định nhưng không có ngày, không rõ lý do (vd câu trong biểu mẫu
      // "Quyết định này có hiệu lực kể từ ngày Tòa án ra quyết định") -> xét câu sau
      for (const s of list) {
        if (s === first) continue;
        const d2 = dateFromClause(s.clause, daySign);
        if (d2) return d2;
      }
      return null;
    }
    for (const s of list) {
      const d = dateFromClause(s.clause, daySign);
      if (d) return d;
    }
  }
  // 3) chỉ có hiệu lực theo từng phần ("Khoản 1 Điều 1 Thông tư này có hiệu lực
  // từ 18/11, Khoản 2 … từ 03/10") -> ngày SỚM nhất
  let best = null;
  for (const s of findStatements(t, true)) {
    if (!s.part) continue;
    const d = dateFromClause(s.clause, daySign);
    if (d && (!best || d < best)) best = d;
  }
  return best;
}

module.exports = {
  getLawDayActive,
  wordsToNumber,
  // để thử: các câu hiệu lực tìm được
  _debug: (text) => findStatements(prepare(text), true),
};
