// Phụ lục / văn bản ban hành kèm theo (do functions/lib/lawAppendix.js tạo ra — cùng format với nextLawTool và lawMachine).
//
// Mỗi phụ lục là 1 mục cấp cao nối vào CUỐI `content`, khóa bắt đầu bằng ký tự
// vô hình U+2062: { "\u2062" + tên: [ {Chương…: [...]}, {Điều…: "..."} ] } hoặc
// { "\u2062" + tên: [{ " ": "nội dung" }] }. App cũ hiện như 1 Điều; app mới vẽ riêng.

export const APPENDIX_MARK = "\u2062";

export function isAppendixKey(key) {
  return typeof key === "string" && key.startsWith(APPENDIX_MARK);
}

// "Phụ lục IV DANH MỤC … (Kèm theo …)" ->
//   { badge: "PHỤ LỤC IV", name: "DANH MỤC …", sub: "(Kèm theo …)", short: "Phụ lục IV" }
// "QUY CHẾ … (Ban hành kèm theo …)" ->
//   { badge: "VĂN BẢN KÈM THEO", name: "QUY CHẾ …", sub: "(Ban hành kèm theo …)", short: "QUY CHẾ …" }
export function parseAppendixTitle(key) {
  const title = String(key || "")
    .replace(/^\u2062/, "")
    .trim();
  const m = title.match(/^(.*?)\s*(\(.*)$/);
  const head = m && m[1] ? m[1] : title;
  const sub = m && m[1] ? m[2] : "";
  // số hiệu phụ lục phải đứng riêng (không nuốt chữ "C" của "CÁC …"): số La Mã, số
  // (3a), hoặc 1 chữ cái IN HOA kiểu tiêu chuẩn "Phụ lục A/B/D" (TT 217/2026/TT-BQP)
  // — chữ cái so phân biệt hoa thường nên "Phụ lục và …" không bị nhận nhầm.
  const pl = head.match(
    /^([Pp][Hh][ỤụUu]\s*[Ll][ỤụUu][Cc](?:\s+(?:[IVXLC]+|\d+[a-zđ]*|[A-ZĐ])(?=[\s.]|$))?)\.?\s*(.*)$/u,
  );
  if (pl) {
    return {
      badge: pl[1].toUpperCase(),
      name: pl[2] || "",
      sub,
      short: pl[1],
    };
  }
  return { badge: "VĂN BẢN KÈM THEO", name: head, sub, short: head };
}
