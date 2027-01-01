import React from "react";
import renderer, { act } from "react-test-renderer";
import { Animated, Pressable, Text } from "react-native";
import { State } from "react-native-gesture-handler";
import {
  fireGestureHandler,
  getByGestureTestId,
} from "react-native-gesture-handler/jest-utils";
import {
  closeOpenSwipeableRow,
  SwipeableRow,
} from "../src/components/SwipeableRow";

// 밀어서 나오는 액션. 목록에서 잘못 누르면 되돌릴 수 없는 것(삭제)이 들어 있어서, 무엇이
// 어떤 순서로 불리는지 여기서 잠근다.

function actions(onEdit: () => void, onDelete: () => void) {
  return [
    {
      key: "edit",
      label: "수정",
      icon: "pencil-outline",
      background: "#636366",
      onPress: onEdit,
    },
    {
      key: "delete",
      label: "삭제",
      icon: "trash-outline",
      background: "#FF453A",
      onPress: onDelete,
    },
  ];
}

/** 액션 둘(74 씩)의 판 폭. */
const PANEL = 148;

/** 이 파일이 띄운 트리들. 끝나면 내린다(아래 afterEach). */
const mounted: renderer.ReactTestRenderer[] = [];

/** 줄 하나를 띄운다. swipe 는 그 줄을 왼쪽(음수)·오른쪽(양수)으로 밀었다 뗀다. */
async function mountRow(name: string, onDelete = jest.fn(), onEdit = jest.fn()) {
  return mount(
    <SwipeableRow actions={actions(onEdit, onDelete)}>
      <Text>{name}</Text>
    </SwipeableRow>,
  );
}

async function mount(element: React.ReactElement) {
  let tree: renderer.ReactTestRenderer;
  await act(async () => {
    tree = renderer.create(element);
  });
  mounted.push(tree!);
  // 이름이 같은 제스처는 나중에 띄운 것이 잡힌다 — 띄운 직후의 것이 이 줄의 것이다.
  const gesture = getByGestureTestId("swipeable-row");
  const swipe = (translationX: number, velocityX = 0) =>
    act(async () => {
      fireGestureHandler(gesture, [
        { state: State.BEGAN },
        { state: State.ACTIVE, translationX: translationX / 2, velocityX },
        { state: State.ACTIVE, translationX, velocityX },
        { state: State.END, translationX, velocityX },
      ]);
      jest.runAllTimers();
    });
  return { tree: tree!, swipe };
}

/** 누르거나 밖에서 시킨 뒤, 줄이 제자리에 멈출 때까지. */
const settled = (run: () => void) =>
  act(async () => {
    run();
    jest.runAllTimers();
  });

/** 열려 있는 동안 줄 위에 깔리는 덮개 — 이름 없는 눌림 영역이라 스크린리더에 숨긴 표시로 찾는다. */
function overlays(tree: renderer.ReactTestRenderer) {
  return tree.root.findAll(
    node =>
      node.props.accessibilityElementsHidden === true &&
      typeof node.props.onPress === "function",
  );
}
const isOpen = (tree: renderer.ReactTestRenderer) => overlays(tree).length > 0;

function actionButtons(tree: renderer.ReactTestRenderer) {
  return tree.root.findAll(
    node =>
      node.props.accessibilityRole === "button" &&
      typeof node.props.onPress === "function",
  );
}

beforeEach(() => jest.useFakeTimers());
afterAll(() => jest.useRealTimers());

/**
 * **트리를 남겨 두지 않는다.**
 *
 * 남겨 두면 예약돼 있던 렌더가 테스트가 끝난 뒤에 커밋되고, act 밖 갱신 경고가 teardown
 * 이후에 찍힌다. jest 는 `--runInBand` 에서 그것을 실패로 세므로 — CI 가 그렇게 돈다 —
 * 테스트는 전부 통과인데 종료 코드가 1이 됐다.
 */
afterEach(async () => {
  await act(async () => {
    for (const tree of mounted) {
      tree.unmount();
    }
  });
  mounted.length = 0;
});

describe("SwipeableRow", () => {
  it("줄 내용과 액션을 함께 들고 있고, 삭제가 가장 바깥(오른쪽 끝)이다", async () => {
    // 액션은 처음부터 그려 두고 화면 밖에 둔다(밀면 그 자리로 들어온다). 그래서 트리에는 처음부터 있다 —
    // 이 사실을 모르면 "전체에서 라벨로 찾기" 하는 테스트가 시트를 안 눌러도 통과한다.
    const { tree } = await mountRow("web-prod-01");
    expect(
      tree.root.findAllByType(Text).some(n => n.props.children === "web-prod-01"),
    ).toBe(true);
    // 엄지가 먼저 닿는 자리가 수정이다. 삭제를 한 칸 더 가게 두는 것이 잘못 누름을 줄인다.
    expect(actionButtons(tree).map(n => n.props.accessibilityLabel)).toEqual(
      expect.arrayContaining(["수정", "삭제"]),
    );
    const labels = actionButtons(tree).map(n => n.props.accessibilityLabel);
    expect(labels.indexOf("수정")).toBeLessThan(labels.indexOf("삭제"));
  });

  it("액션 판의 절반을 넘게 밀어야 열리고, 덜 밀면 도로 닫힌다", async () => {
    const { tree, swipe } = await mountRow("web-prod-01");
    await swipe(-(PANEL / 2) + 4);
    expect(isOpen(tree)).toBe(false);
    await swipe(-(PANEL / 2) - 4);
    expect(isOpen(tree)).toBe(true);
    // 열린 줄도 절반을 넘게 되돌려야 닫힌다.
    await swipe(PANEL / 2 - 4);
    expect(isOpen(tree)).toBe(true);
    await swipe(PANEL / 2 + 4);
    expect(isOpen(tree)).toBe(false);
  });

  it("짧게 밀어도 빠르게 튕기면 열린다", async () => {
    const { tree, swipe } = await mountRow("web-prod-01");
    await swipe(-30, -1200);
    expect(isOpen(tree)).toBe(true);
  });

  it("오른쪽으로 밀면 아무 일도 없다", async () => {
    const { tree, swipe } = await mountRow("web-prod-01");
    await swipe(PANEL, 1200);
    expect(isOpen(tree)).toBe(false);
  });

  // 고칠 것이 없는 줄(팀 호스트)도 밀기 줄로 감싼다 — 밀기 줄이 없으면 카드를 밀다 손을 뗀 것이 누르기로
  // 읽혀 접속이 시작됐다.
  it("액션이 없으면 오른쪽 판 없이 미는 손짓만 받고 열리지 않는다", async () => {
    const { tree, swipe } = await mount(
      <SwipeableRow actions={[]}>
        <Text>team-bastion</Text>
      </SwipeableRow>,
    );
    expect(actionButtons(tree)).toHaveLength(0);
    await swipe(-PANEL, -1200);
    expect(isOpen(tree)).toBe(false);
    expect(
      tree.root.findAllByType(Text).some(n => n.props.children === "team-bastion"),
    ).toBe(true);
  });

  it("액션을 누르면 줄을 닫고 나서 실행한다", async () => {
    // 확인창이 열린 줄 위로 올라오면, 돌아왔을 때 그 줄만 열린 채로 남는다.
    const order: string[] = [];
    const { tree, swipe } = await mountRow("web-prod-01", jest.fn(() => order.push("delete")));
    await swipe(-PANEL);
    const spring = jest.spyOn(Animated, "spring");
    spring.mockImplementationOnce((value, config) => {
      order.push(`close ${String(config.toValue)}`);
      return Animated.timing(value, { toValue: 0, duration: 0, useNativeDriver: true });
    });
    const remove = actionButtons(tree).find(
      n => n.props.accessibilityLabel === "삭제",
    )!;
    await settled(() => remove.props.onPress());
    spring.mockRestore();
    expect(order).toEqual(["close 0", "delete"]);
    expect(isOpen(tree)).toBe(false);
  });

  it("한 줄을 열면 앞서 열려 있던 줄이 닫힌다", async () => {
    const first = await mountRow("first");
    await first.swipe(-PANEL);
    expect(isOpen(first.tree)).toBe(true);

    // 열린 줄이 여럿 남으면 어느 것의 삭제를 누르는지 알 수 없다.
    const second = await mountRow("second");
    await second.swipe(-PANEL);
    expect(isOpen(second.tree)).toBe(true);
    expect(isOpen(first.tree)).toBe(false);
  });

  it("열려 있는 동안에는 줄을 눌러도 아래로 탭이 가지 않고 닫기만 한다", async () => {
    // 지우려고 열어 둔 줄을 눌렀는데 그 호스트에 접속해 버리면 안 된다.
    const onCardPress = jest.fn();
    const { tree, swipe } = await mount(
      <SwipeableRow actions={actions(jest.fn(), jest.fn())}>
        <Pressable accessibilityLabel="카드" onPress={onCardPress}>
          <Text>web-prod-01</Text>
        </Pressable>
      </SwipeableRow>,
    );
    // 닫혀 있을 때는 덮개가 없다 — 평소 탭이 카드로 가야 한다.
    expect(overlays(tree)).toHaveLength(0);
    await swipe(-PANEL);
    await settled(() => overlays(tree)[0].props.onPress());
    expect(onCardPress).not.toHaveBeenCalled();
    expect(isOpen(tree)).toBe(false);
  });

  it("바깥에서도 열린 줄을 닫을 수 있다", async () => {
    // 목록 스크롤·화면 이동은 이 줄을 모른다. 그쪽에서 부를 수 있어야 한다.
    const { tree, swipe } = await mountRow("web-prod-01");
    await swipe(-PANEL);
    await settled(closeOpenSwipeableRow);
    expect(isOpen(tree)).toBe(false);
  });

  it("열린 채 사라진 줄은 다음 줄을 열 때 건드리지 않는다", async () => {
    const gone = await mountRow("gone");
    await gone.swipe(-PANEL);
    await act(async () => {
      gone.tree.unmount();
    });
    mounted.splice(mounted.indexOf(gone.tree), 1);
    const next = await mountRow("next");
    await next.swipe(-PANEL);
    expect(isOpen(next.tree)).toBe(true);
  });
});
