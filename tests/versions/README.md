# 버전을 섞어 쓰는 동기화 시험

이미 나간 앱과 서버를 지금 코드와 함께 돌려, 볼트가 어긋나거나 사라지지 않는지 본다. 나간 버전은 태그(`v1.10.1` 등)의 코드를 고치지 않고 쓰고, 서버도 실제 서버를 띄운다. 앱은 기기마다 프로세스 하나다.

```bash
npm run test:versions
```

Go와 git 태그가 있어야 한다. 처음에는 나간 서버를 빌드하느라 1~2분 더 걸린다. 그것은 `node_modules/.cache/dolgate-versions` 에 두고 다시 쓴다.

무작위 시험은 `mixed.test.ts` 다. 실패하면 이름에 적힌 씨앗으로 다시 돌린다.

```bash
SEED=13 SEEDS=1 node --test tests/versions/mixed.test.ts
```

## 출시하면 할 일

[releases.ts](releases.ts) 에 그 버전을 한 줄 더한다. 빠뜨리면 `releases.test.ts` 가 알린다. 지금 앱에 붙이는 코드(`apps/desktop.ts`, `apps/phone.ts`)가 그 버전에 맞지 않게 되면, 그때의 것을 `apps/desktop-1.10.ts` 처럼 이름을 붙여 남긴다.

## 파일

| 파일 | 하는 일 |
|---|---|
| `everyday` | 종류마다 만들고 고치고 지우기. 만드는 앱과 고치는 앱의 모든 짝 |
| `newer-fields` | 다음 버전이 더한 칸과 종류를 옛 버전과 섞어 쓰기 |
| `offline` | 끊긴 채 고친 것이 만날 때 |
| `updates` | 업데이트, 1.10.1 로 되돌리기 |
| `accounts` | 로그아웃, 다른 계정, 새 기기, 볼트 초기화 |
| `clocks` · `failures` · `large` | 시계 어긋남 · 끊기고 겹치는 요청 · 아주 많거나 큰 기록 |
| `teams` | 팀 볼트 |
| `logs` | 로그와 리플레이 |
| `mixed` | 여러 버전을 아무 순서로나 |

`build.ts` 가 앱과 서버를 만들고, `apps/` 가 앱을 그 버전의 화면이 하던 대로 부르고, `world.ts` 와 `device.ts` 가 서버와 기기를 켜고 끈다.
