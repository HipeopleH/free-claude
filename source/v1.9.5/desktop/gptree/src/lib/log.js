// Structured logging: every line is JSON on stderr so a supervisor can parse it,
// human summary goes to stdout at the end. Levels: debug < info < warn < error.

export function createLogger({ level = "info", sink = process.stderr } = {}) {
  const order = { debug: 10, info: 20, warn: 30, error: 40 };
  const floor = order[level] ?? 20;

  const emit = (lvl, event, fields = {}) => {
    if (order[lvl] < floor) return;
    const line = JSON.stringify({ ts: new Date().toISOString(), level: lvl, event, ...fields });
    sink.write(`${line}\n`);
  };

  return {
    debug: (event, fields) => emit("debug", event, fields),
    info: (event, fields) => emit("info", event, fields),
    warn: (event, fields) => emit("warn", event, fields),
    error: (event, fields) => emit("error", event, fields),
    child: (base) => {
      const wrap = (lvl) => (event, fields = {}) => emit(lvl, event, { ...base, ...fields });
      return { debug: wrap("debug"), info: wrap("info"), warn: wrap("warn"), error: wrap("error") };
    },
  };
}
