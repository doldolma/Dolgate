const path = require("path");

const appRoot = path.resolve(__dirname, "..");

// react-native 는 cli.js 를 exports 에 싣지 않는다. 그래서 `require.resolve("react-native/cli.js")`
// 는 ERR_PACKAGE_PATH_NOT_EXPORTED 로 죽는다. 패키지 자리를 찾아 그 안의 파일을 가리킨다.
const reactNativeCli = path.join(
  path.dirname(
    require.resolve("react-native/package.json", { paths: [appRoot] }),
  ),
  "cli.js",
);

module.exports = { reactNativeCli };
