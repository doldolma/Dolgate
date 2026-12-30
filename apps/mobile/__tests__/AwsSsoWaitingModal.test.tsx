import React from 'react';
import { Modal } from 'react-native';
import renderer, { act } from 'react-test-renderer';
import { AwsSsoWaitingModal } from '../src/components/AwsSsoWaitingModal';

const prompt = {
  browserUrl: 'https://oidc.ap-northeast-2.amazonaws.com/authorize',
  hostLabel: 'web-1',
  targetProfileName: 'prod',
  sourceProfileName: 'prod',
  chainSummary: 'prod · web-1',
  onCancel: jest.fn(),
  onShown: jest.fn(),
};

it('다 뜨면 로그인 쪽에 알린다 — 그때 브라우저를 연다', () => {
  let tree!: renderer.ReactTestRenderer;
  act(() => {
    tree = renderer.create(
      <AwsSsoWaitingModal prompt={prompt} onCancel={jest.fn()} onReopen={jest.fn()} />,
    );
  });
  expect(prompt.onShown).not.toHaveBeenCalled();

  act(() => tree.root.findByType(Modal).props.onShow());

  expect(prompt.onShown).toHaveBeenCalledTimes(1);
});

it('취소와 다시 열기를 누를 수 있다', () => {
  const onCancel = jest.fn();
  const onReopen = jest.fn();
  let tree!: renderer.ReactTestRenderer;
  act(() => {
    tree = renderer.create(
      <AwsSsoWaitingModal prompt={prompt} onCancel={onCancel} onReopen={onReopen} />,
    );
  });
  const press = (text: string) => {
    const button = tree.root.find(
      (node) =>
        typeof node.props.onPress === 'function' &&
        node.findAll((child) => child.children.includes(text)).length > 0,
    );
    act(() => button.props.onPress());
  };

  press('취소');
  expect(onCancel).toHaveBeenCalledTimes(1);
  expect(onReopen).not.toHaveBeenCalled();
  press('브라우저 다시 열기');
  expect(onReopen).toHaveBeenCalledTimes(1);
});
