const { stdout, stderr } = require("process");

class TConsole extends console.Console {
  constructor(...args) {
    super(...args);
    this.tslog_tz = "Asia/Singapore";
  }
  set_tz(tz) {
    this.tslog_tz = tz;
  }
  tsdate() {
    return gentsdate(Date.now(), { timeZoneName: "short" });
  }
  log(data, ...args) {
    super.log(`${this.tsdate()} --- `, util.format(data, ...args));
  }
  warn(data, ...args) {
    super.warn(`${this.tsdate()} :::WARN::: `, util.format(data, ...args));
  }
  error(data, ...args) {
    super.error(`${this.tsdate()} ###ERROR### `, util.format(data, ...args));
  }
}
const dtcon = new TConsole({ stdout, stderr });

module.exports = dtcon;
