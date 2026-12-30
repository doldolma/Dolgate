const nothing = require("./nothing.cjs");

const known = {
  // 아이폰 배포판에는 팀이 없다.
  Platform: { OS: "android", select: (choices) => choices.android ?? choices.native ?? choices.default },
  AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
  Linking: { addEventListener: () => ({ remove() {} }), getInitialURL: async () => null },
  NativeModules: {},
};
module.exports = new Proxy(known, { get: (target, name) => (name in target ? target[name] : nothing[name]) });
