const saved = require("./files.cjs")("app");

const storage = {
  getItem: async (key) => saved.get(key),
  setItem: async (key, value) => saved.set(key, value),
  removeItem: async (key) => saved.remove(key),
  getAllKeys: async () => saved.keys(),
  getMany: async (keys) => Object.fromEntries(keys.map((key) => [key, saved.get(key)])),
  setMany: async (entries) => Object.entries(entries).forEach(([key, value]) => saved.set(key, value)),
  removeMany: async (keys) => keys.forEach((key) => saved.remove(key)),
  multiGet: async (keys) => keys.map((key) => [key, saved.get(key)]),
  multiSet: async (entries) => entries.forEach(([key, value]) => saved.set(key, value)),
  multiRemove: async (keys) => keys.forEach((key) => saved.remove(key)),
  clear: async () => saved.keys().forEach((key) => saved.remove(key)),
};
module.exports = { __esModule: true, default: storage, ...storage };
