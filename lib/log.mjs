const CODE = /^[A-Za-z0-9_.-]{1,40}$/;

/**
 * 例外をログに出すときの固定のコードを返す。
 * メッセージやスタックには入力の一部が入りうるので出さない。
 */
export const errorCode = (err, fallback = "error") => {
  const code = err?.code;
  if (typeof code === "string" && CODE.test(code)) return code;
  if (typeof code === "number" && Number.isInteger(code)) return String(code);
  return fallback;
};

/**
 * 想定外の例外を要約する。名前・コード・呼び出し位置だけで、メッセージは含めない。
 */
export const errorSummary = (err) => {
  const name =
    typeof err?.name === "string" && /^[A-Za-z]{1,40}$/.test(err.name)
      ? err.name
      : "unknown";
  const frames = String(err?.stack ?? "")
    .split("\n")
    .filter((line) => /^\s+at .*\((?:file:\/\/|node:)[^()]*\)$/.test(line))
    .slice(0, 3)
    .map((line) => line.trim())
    .join(" | ");
  return `name=${name} code=${errorCode(err)} at=${frames || "-"}`;
};
