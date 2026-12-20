const { stdout, stderr } = require("process");
const util = require("node:util");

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

function gentsdate(epochTime, override_opts = {}) {
  const options = {
    ...{
      day: "2-digit",
      year: "numeric",
      month: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
      fractionalSecondDigits: 3,
      timeZoneName: "long",
      timeZone: "Asia/Singapore",
    },
    ...override_opts,
  };
  const dtf = new Intl.DateTimeFormat("en-us", options);
  const pt = dtf.formatToParts(epochTime);
  const p = pt.reduce((acc, part) => {
    acc[part.type] = part.value;
    return acc;
  }, {});
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}.${p.fractionalSecond} ${p.timeZoneName}`;
}

const dtcon = new TConsole({ stdout, stderr });

module.exports = dtcon;
