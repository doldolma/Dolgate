module.exports = {
  preset: '@react-native/jest-preset',
  setupFiles: [
    // 화면 조각만 띄우는 시험이 많다 — 앱 맨 위의 GestureHandlerRootView 를 일일이 두르지 않는다.
    'react-native-gesture-handler/jest-setup/disableRootViewCheck.js',
    '<rootDir>/jest.setup.js',
  ],
  setupFilesAfterEnv: ['<rootDir>/jest.each-test.js'],
  transformIgnorePatterns: [
    'node_modules/(?!(jest-)?react-native|@react-native|@react-navigation|react-native-gesture-handler|react-native-screens|react-native-safe-area-context|react-native-webview|react-native-vector-icons|@noble|@dolssh/shared-core|@fressh|@aws-sdk|@smithy)',
  ],
};
