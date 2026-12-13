// Trường thông tin CƠ BẢN bắt buộc trước khi push (bản app: src/lawInfoCheck.js
// — giữ 2 bản giống nhau). Thiếu -> chặn push, báo rõ trường nào để sửa ở màn sửa.
// Ngày hiệu lực KHÔNG nằm đây: công văn / văn bản hiệu lực theo văn bản khác có thể
// để trống (LawScreen chỉ hỏi xác nhận).

const list = (v) =>
  (Array.isArray(v) ? v : v == null ? [] : String(v).split(";"))
    .map((s) => String(s == null ? "" : s).trim())
    .filter(Boolean);
const text = (v) => String(v == null ? "" : v).trim();
const validDate = (v) => !!text(v) && !isNaN(new Date(v).getTime());

function missingLawInfo(info) {
  if (!info) return ["Toàn bộ thông tin"];
  const miss = [];
  if (!text(info.lawNumber)) miss.push("Số hiệu (lawNumber)");
  if (!text(info.lawKind)) miss.push("Loại văn bản (lawKind)");
  if (!list(info.unitPublish).length) miss.push("Cơ quan ban hành (unitPublish)");
  if (!validDate(info.lawDaySign)) miss.push("Ngày ký (lawDaySign)");
  if (!text(info.lawDescription)) miss.push("Trích yếu (lawDescription)");
  if (!text(info.lawNameDisplay)) miss.push("Tên hiển thị (lawNameDisplay)");

  const names = list(info.nameSign);
  const roles = Array.isArray(info.roleSign) ? info.roleSign.map(text) : list(info.roleSign);
  if (!names.length) miss.push("Người ký (nameSign)");
  if (!roles.filter(Boolean).length) miss.push("Chức vụ người ký");
  else if (names.length && (roles.length < names.length || roles.slice(0, names.length).some((r) => !r)))
    miss.push(`Chức vụ người ký (có ${names.length} người ký nhưng chỉ ${roles.filter(Boolean).length} chức vụ)`);
  return miss;
}
module.exports = { missingLawInfo };
