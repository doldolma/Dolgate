/** 무엇을 읽고 불러도 아무 일도 하지 않는 모듈. */
function make() {
  return new Proxy(function () {}, {
    get(target, name) {
      if (name === "__esModule") return true;
      if (name === "then") return undefined;
      if (name === Symbol.toPrimitive) return () => "";
      return name in target ? target[name] : (target[name] = make());
    },
    apply: () => make(),
    construct: () => make(),
  });
}
module.exports = make();
