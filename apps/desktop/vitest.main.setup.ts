import { initMainI18n } from './src/main/i18n';

// 테스트는 한국어 원문을 기대한다(한국어가 소스 언어). 초기화하지 않으면 t() 가 빈
// 문자열을 돌려줘 메시지 단정이 전부 깨진다.
initMainI18n('ko', 'ko-KR');

// 테스트는 바깥 인터넷에 나가지 않는다. 막지 않으면 서버를 가짜로 바꾸지 않은 테스트가 기본 주소인 운영 서버로 요청을 보낸다.
// 이 컴퓨터에 띄운 시험 서버에는 나간다.
const localFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const { hostname } = new URL(input instanceof Request ? input.url : String(input));
  return ['localhost', '127.0.0.1'].includes(hostname)
    ? localFetch(input, init)
    : Promise.reject(new TypeError('fetch failed'));
};
