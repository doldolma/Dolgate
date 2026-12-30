/** 값 하나를 파일 하나로 둔다 — 앱을 껐다 켜도 남고, 다른 버전의 앱이 이어 읽는다. */
const { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } = require("node:fs");
const path = require("node:path");

module.exports = function files(name) {
  const folder = path.join(process.env.DATA_DIR, name);
  mkdirSync(folder, { recursive: true });
  const at = (key) => path.join(folder, encodeURIComponent(key));
  const writing = path.join(process.env.DATA_DIR, `${name}.writing`);
  return {
    keys: () => readdirSync(folder).map(decodeURIComponent),
    get(key) {
      try {
        return readFileSync(at(key), "utf8");
      } catch {
        return null;
      }
    },
    // 폰의 저장소처럼 한 번에 바꾼다 — 쓰는 도중에 죽어도 반만 남지 않는다.
    set(key, value) {
      writeFileSync(writing, value);
      renameSync(writing, at(key));
    },
    remove: (key) => rmSync(at(key), { force: true }),
  };
};
