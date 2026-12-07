/**
 * Thẻ "Neurons Workers AI": hôm nay đã dùng bao nhiêu trong 10.000 neuron miễn phí của
 * Cloudflare (reset 00:00 UTC = 07:00 giờ VN), chia theo model, và dự đoán giờ hết theo
 * tốc độ dùng từ đầu ngày. Số liệu từ /neuronUsage (Analytics Cloudflare trễ vài phút).
 */
import { useState, useEffect, useCallback } from "react";
import { View, Text, TouchableOpacity, ActivityIndicator, StyleSheet } from "react-native";
import { getNeuronUsage } from "./api";

const fmt = (n) => Math.round(n).toLocaleString("vi-VN");

// Giờ máy dạng HH:mm, thêm ngày/tháng nếu không phải hôm nay.
function clock(t) {
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, "0");
  const hm = `${p(d.getHours())}:${p(d.getMinutes())}`;
  const today = new Date();
  return d.toDateString() === today.toDateString() ? hm : `${hm} ${p(d.getDate())}/${p(d.getMonth() + 1)}`;
}

function duration(ms) {
  const m = Math.max(0, Math.round(ms / 60000));
  const h = Math.floor(m / 60);
  return h ? `${h} giờ ${m % 60} phút` : `${m} phút`;
}

// Tên ngắn cho model: "@cf/qwen/qwen3.8-27b" -> "qwen3.8-27b"
const shortModel = (m) => String(m).split("/").pop();

function forecast(u) {
  const now = Date.parse(u.now) || Date.now();
  const reset = Date.parse(u.resetAt);
  const start = reset - 86400000;
  const used = u.totalNeurons;
  const left = u.freeLimit - used;
  if (left <= 0) return { text: `Đã hết neuron miễn phí. Có lại lúc ${clock(reset)}.`, bad: true };
  const elapsedH = (now - start) / 3600000;
  // Đầu ngày (< 30 phút) chưa đủ dữ liệu để ước tốc độ.
  if (elapsedH < 0.5 || used <= 0) return { text: "Chưa đủ dữ liệu để dự đoán giờ hết.", bad: false };
  const perH = used / elapsedH;
  const emptyAt = now + (left / perH) * 3600000;
  if (emptyAt >= reset) {
    return { text: `Tốc độ ~${fmt(perH)} neuron/giờ: đủ dùng tới lúc reset.`, bad: false };
  }
  return {
    text: `Tốc độ ~${fmt(perH)} neuron/giờ: dự kiến HẾT lúc ${clock(emptyAt)} (còn ${duration(emptyAt - now)}).`,
    bad: true,
  };
}

export default function NeuronCard({ refreshKey }) {
  const [u, setU] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      setU(await getNeuronUsage());
    } catch (e) {
      setError(e.message || String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load, refreshKey]);

  const hasTotal = u && typeof u.totalNeurons === "number";
  const pct = hasTotal ? Math.min(1, u.totalNeurons / u.freeLimit) : 0;
  const barColor = pct >= 0.9 ? "#ff6b6b" : pct >= 0.7 ? "#FF9800" : "#4CAF50";
  const fc = hasTotal ? forecast(u) : null;

  return (
    <View style={styles.card}>
      <View style={styles.head}>
        <Text style={styles.title}>
          Neurons Workers AI{u?.source === "estimate" ? <Text style={styles.dim}> (ước tính)</Text> : null}
        </Text>
        <TouchableOpacity onPress={load} disabled={loading}>
          {loading ? <ActivityIndicator size="small" color="#FF9800" /> : <Text style={styles.reload}>↻</Text>}
        </TouchableOpacity>
      </View>

      {!!error && <Text style={styles.error}>Lỗi: {error}</Text>}

      {u && (
        <>
          {hasTotal ? (
            <>
              <Text style={styles.big}>
                {fmt(u.totalNeurons)} <Text style={styles.dim}>/ {fmt(u.freeLimit)}</Text>
                <Text style={styles.dim}>  ({Math.round(pct * 100)}%)</Text>
              </Text>
              <View style={styles.track}>
                <View style={[styles.fill, { width: `${pct * 100}%`, backgroundColor: barColor }]} />
              </View>
              <Text style={styles.line}>Còn {fmt(Math.max(0, u.freeLimit - u.totalNeurons))} neuron</Text>
              <Text style={[styles.line, fc.bad && styles.warn]}>{fc.text}</Text>
            </>
          ) : (
            <Text style={styles.error}>Không lấy được tổng: {u.analyticsError}</Text>
          )}

          <Text style={styles.line}>
            Reset lúc {clock(u.resetAt)} (còn {duration(Date.parse(u.resetAt) - (Date.parse(u.now) || Date.now()))})
          </Text>

          {u.byModel?.length > 0 && (
            <View style={styles.models}>
              {u.byModel.map((m) => (
                <View key={m.model} style={styles.modelRow}>
                  <Text style={styles.modelName} numberOfLines={1}>
                    {shortModel(m.model)}
                  </Text>
                  <Text style={styles.modelVal}>{fmt(m.neurons)}</Text>
                </View>
              ))}
            </View>
          )}

          <Text style={styles.note}>
            LLM (askLawAI) tự đếm: {fmt(u.llmNeurons)} / trần {fmt(u.cap)} neuron, vượt trần thì chuyển
            sang OpenRouter.{u.embedCap
              ? ` Embed bge-m3 tự đếm: ${fmt(u.embedNeurons)} / trần ${fmt(u.embedCap)} neuron, vượt trần thì dừng embed tới 07:00.`
              : typeof u.embedNeurons === "number"
                ? ` Embed bge-m3 tự đếm: ${fmt(u.embedNeurons)} neuron (không giới hạn).`
                : ""} Số Analytics của Cloudflare trễ vài phút.
            {u.source === "estimate" && u.analyticsError
              ? `
Đang dùng số Worker tự đếm vì Analytics lỗi: ${u.analyticsError}`
              : ""}
          </Text>
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    borderWidth: 1,
    borderColor: "#333",
    borderRadius: 10,
    backgroundColor: "#1a1a1a",
    padding: 10,
    marginBottom: 12,
  },
  head: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginBottom: 6 },
  title: { color: "#eee", fontSize: 16, fontWeight: "600" },
  reload: { color: "#FF9800", fontSize: 18, paddingHorizontal: 6 },
  big: { color: "#eee", fontSize: 22, fontWeight: "700" },
  dim: { color: "#888", fontSize: 14, fontWeight: "400" },
  track: { height: 10, borderRadius: 5, backgroundColor: "#2a2a2a", overflow: "hidden", marginVertical: 8 },
  fill: { height: "100%", borderRadius: 5 },
  line: { color: "#bbb", fontSize: 13, marginTop: 2 },
  warn: { color: "#FF9800" },
  error: { color: "#ff6b6b", marginVertical: 4 },
  models: { marginTop: 8, borderTopWidth: 1, borderTopColor: "#262626", paddingTop: 6 },
  modelRow: { flexDirection: "row", justifyContent: "space-between", paddingVertical: 2 },
  modelName: { color: "#90CAF9", fontSize: 13, flex: 1, marginRight: 8 },
  modelVal: { color: "#ddd", fontSize: 13, fontFamily: "monospace" },
  note: { color: "#777", fontSize: 11, marginTop: 8 },
});
