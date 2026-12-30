const saved = require("./files.cjs")("keychain");

const slot = (options) => options?.service ?? "default";
module.exports = {
  ACCESSIBLE: {},
  async getGenericPassword(options) {
    const entry = saved.get(slot(options));
    return entry ? JSON.parse(entry) : false;
  },
  async setGenericPassword(username, password, options) {
    saved.set(slot(options), JSON.stringify({ username, password }));
    return true;
  },
  async resetGenericPassword(options) {
    saved.remove(slot(options));
    return true;
  },
};
