import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { AiSettings, CodexModel } from '@shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { storeState } = vi.hoisted(() => ({
  storeState: {
    testAiConnection: vi.fn(),
    setAiApiKey: vi.fn(),
    clearAiApiKey: vi.fn(),
    getAiApiKeyStatus: vi.fn(),
    openExternalUrl: vi.fn(),
    getAiSearchKeyStatus: vi.fn(),
    setAiSearchKey: vi.fn(),
    clearAiSearchKey: vi.fn(),
    codexLoginStart: vi.fn(),
    getCodexAuthStatus: vi.fn(),
    isCodexDownloading: vi.fn(),
    codexLogout: vi.fn(),
    getCodexUsage: vi.fn(),
    listCodexModels: vi.fn(),
    listAnthropicModels: vi.fn(),
  },
}));

vi.mock('../store/appStore', () => ({
  useAppStore: (selector: (state: unknown) => unknown) => selector(storeState),
}));

import { AiSettingsPanel, buildCodexModelOptions } from './AiSettingsPanel';

const CODEX_SETTINGS: AiSettings = {
  enabled: true,
  providerId: 'codex',
  baseUrl: undefined,
  model: '',
  temperature: undefined,
  contextTokens: 128000,
};

function codexModel(overrides: Partial<CodexModel> & Pick<CodexModel, 'id'>): CodexModel {
  return {
    displayName: overrides.id,
    description: null,
    isDefault: false,
    ...overrides,
  };
}

// codex 0.179.0 의 model/list 와 같은 모양. GPT-5.6-Sol 은 서버가 설명을 고친 경우를 흉내 낸다.
const LIVE_MODELS: CodexModel[] = [
  codexModel({
    id: 'gpt-6.3-astra',
    displayName: 'GPT-6.3-Astra',
    description: 'Our most capable and intuitive model.',
    isDefault: true,
  }),
  codexModel({
    id: 'gpt-5.6-sol',
    displayName: 'GPT-5.6-Sol',
    description: 'Retired workhorse model.',
  }),
  codexModel({
    id: 'gpt-6.2-nova',
    displayName: 'GPT-6.2-Nova',
    description: 'Brand new model.',
  }),
];

describe('buildCodexModelOptions', () => {
  it('uses the fallback list (0.179.0 catalog order) before model/list arrives', () => {
    const fallbackIds = [
      'auto',
      'gpt-6.3-astra',
      'gpt-6.2-sol',
      'gpt-6.2-astra',
      'gpt-6.1-terra',
      'gpt-6.1-sol',
      'gpt-6-astra',
      'gpt-6-sol',
      'gpt-6-luna',
      'gpt-5.6-sol',
      'gpt-5.6-terra',
      'gpt-5.6-luna',
      'gpt-5.5',
    ];
    expect(buildCodexModelOptions(null).map((option) => option.id)).toEqual(fallbackIds);
    expect(buildCodexModelOptions([]).map((option) => option.id)).toEqual(fallbackIds);
  });

  it('keeps a translation only while the server description still matches its source', () => {
    const [auto, latest, changed, unknown] = buildCodexModelOptions(LIVE_MODELS);
    expect(auto).toMatchObject({
      id: 'auto',
      descriptionKey: 'ai.model.autoDescriptionWithDefault',
      descriptionParams: { model: 'GPT-6.3 Astra' },
    });
    expect(latest).toMatchObject({
      id: 'gpt-6.3-astra',
      label: 'GPT-6.3 Astra',
      descriptionKey: 'ai.model.gpt63astra',
    });
    expect(changed).toEqual({
      id: 'gpt-5.6-sol',
      label: 'GPT-5.6 Sol',
      description: 'Retired workhorse model.',
    });
    expect(unknown).toEqual({
      id: 'gpt-6.2-nova',
      label: 'GPT-6.2-Nova',
      description: 'Brand new model.',
    });
  });

  it('names an unknown default model by its server display name', () => {
    const [auto] = buildCodexModelOptions([
      codexModel({ id: 'gpt-7-sol', displayName: 'GPT-7-Sol', isDefault: true }),
    ]);
    expect(auto.descriptionParams).toEqual({ model: 'GPT-7-Sol' });
  });
});

describe('AiSettingsPanel codex download', () => {
  const SIGNED_OUT = { authenticated: false, authMode: null, email: null, planType: null };
  beforeEach(() => {
    for (const fn of Object.values(storeState)) {
      fn.mockReset();
    }
    storeState.getAiApiKeyStatus.mockResolvedValue({ hasKey: false });
    storeState.getAiSearchKeyStatus.mockResolvedValue({ hasKey: false });
    storeState.getCodexUsage.mockResolvedValue({ planType: null, primary: null, secondary: null });
    storeState.listCodexModels.mockResolvedValue([]);
  });

  it('says it is downloading instead of checking, then shows the account or why it failed', async () => {
    let finish!: (status: unknown) => void;
    storeState.getCodexAuthStatus.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    storeState.isCodexDownloading.mockResolvedValue(true);
    render(<AiSettingsPanel settings={CODEX_SETTINGS} onUpdateSettings={vi.fn()} />);
    expect(await screen.findByText('Codex를 내려받는 중…')).toBeInTheDocument();

    finish({ authenticated: true, authMode: 'chatgpt', email: 'dev@example.com', planType: 'pro' });
    expect(await screen.findByText(/dev@example\.com/)).toBeInTheDocument();
    expect(screen.queryByText('Codex를 내려받는 중…')).toBeNull();

    storeState.getCodexAuthStatus.mockRejectedValueOnce(new Error('인터넷 연결을 확인하고 다시 시도해 주세요.'));
    fireEvent.click(screen.getByRole('button', { name: '상태 새로고침' }));
    expect(await screen.findByText('인터넷 연결을 확인하고 다시 시도해 주세요.')).toBeInTheDocument();
  });

  it('downloads when a first-time user signs in, and opens the browser only after that', async () => {
    let finish!: (start: unknown) => void;
    storeState.getCodexAuthStatus.mockResolvedValue(SIGNED_OUT);
    storeState.isCodexDownloading.mockResolvedValue(false);
    render(<AiSettingsPanel settings={CODEX_SETTINGS} onUpdateSettings={vi.fn()} />);
    expect(await screen.findByText('로그인이 필요합니다.')).toBeInTheDocument();

    storeState.isCodexDownloading.mockResolvedValue(true);
    storeState.codexLoginStart.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    fireEvent.click(screen.getByText('Codex 로그인'));
    // 계정 칸과 로그인 단추가 함께 바뀐다.
    await waitFor(() => expect(screen.getAllByText('Codex를 내려받는 중…')).toHaveLength(2));
    expect(storeState.openExternalUrl).not.toHaveBeenCalled();

    finish({ loginId: 'L1', authUrl: 'https://auth.example/login' });
    await waitFor(() => expect(storeState.openExternalUrl).toHaveBeenCalledWith('https://auth.example/login'));
    expect(screen.getByText('브라우저에서 로그인 대기 중…')).toBeInTheDocument();
    expect(screen.queryByText('Codex를 내려받는 중…')).toBeNull();
  });
});

describe('AiSettingsPanel codex model select', () => {
  beforeEach(() => {
    for (const fn of Object.values(storeState)) {
      fn.mockReset();
    }
    storeState.isCodexDownloading.mockResolvedValue(false);
    storeState.getAiApiKeyStatus.mockResolvedValue({ hasKey: false });
    storeState.getAiSearchKeyStatus.mockResolvedValue({ hasKey: false });
    storeState.getCodexUsage.mockResolvedValue({ planType: null, primary: null, secondary: null });
  });

  it('shows translated copy for current models and the server original once it changes', async () => {
    storeState.getCodexAuthStatus.mockResolvedValue({
      authenticated: true,
      authMode: 'chatgpt',
      email: 'dev@example.com',
      planType: 'pro',
    });
    storeState.listCodexModels.mockResolvedValue(LIVE_MODELS);

    render(<AiSettingsPanel settings={CODEX_SETTINGS} onUpdateSettings={vi.fn()} />);

    expect(
      await screen.findByRole('option', { name: 'Auto (권장) - Codex 권장 모델 자동 선택 (현재: GPT-6.3 Astra)' }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('option', { name: 'GPT-6.3 Astra - 가장 뛰어나고 직관적인 모델' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'GPT-5.6 Sol - Retired workhorse model.' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'GPT-6.2-Nova - Brand new model.' })).toBeInTheDocument();
  });

  it('shows the translated fallback list before sign-in', async () => {
    storeState.getCodexAuthStatus.mockResolvedValue({
      authenticated: false,
      authMode: null,
      email: null,
      planType: null,
    });

    render(<AiSettingsPanel settings={CODEX_SETTINGS} onUpdateSettings={vi.fn()} />);

    expect(
      await screen.findByRole('option', { name: 'GPT-5.6 Sol - 코딩과 일상 작업을 위한 레거시 모델' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'GPT-6.3 Astra - 가장 뛰어나고 직관적인 모델' })).toBeInTheDocument();
    expect(
      screen.getByRole('option', { name: 'GPT-6 Astra - 복잡한 코딩과 전문 작업을 위한 이전 세대 모델' }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /GPT-5\.4/ })).not.toBeInTheDocument();
    expect(storeState.listCodexModels).not.toHaveBeenCalled();
  });
});

const CLAUDE_SETTINGS: AiSettings = {
  ...CODEX_SETTINGS,
  providerId: 'anthropic',
  model: 'claude-sonnet-4-5',
};

const CLAUDE_MODELS = [
  { id: 'claude-opus-5-5', displayName: 'Claude Opus 5.5' },
  { id: 'claude-haiku-5-5', displayName: 'Claude Haiku 5.5' },
];

describe('AiSettingsPanel claude model select', () => {
  beforeEach(() => {
    for (const fn of Object.values(storeState)) {
      fn.mockReset();
    }
    storeState.getAiSearchKeyStatus.mockResolvedValue({ hasKey: false });
  });

  it('lets you pick a Claude model from the list fetched with the saved key', async () => {
    storeState.getAiApiKeyStatus.mockResolvedValue({ hasKey: true });
    storeState.listAnthropicModels.mockResolvedValue(CLAUDE_MODELS);

    render(<AiSettingsPanel settings={CLAUDE_SETTINGS} onUpdateSettings={vi.fn()} />);

    expect(
      await screen.findByRole('option', { name: 'Claude Opus 5.5 (claude-opus-5-5)' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Claude Haiku 5.5 (claude-haiku-5-5)' })).toBeInTheDocument();
    // 저장된 값이 목록에 없어도 지우지 않고 그대로 보여 준다.
    expect(screen.getByRole('option', { name: '현재 설정값 - claude-sonnet-4-5' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'AI Model' })).toHaveValue('claude-sonnet-4-5');
    expect(screen.queryByRole('textbox', { name: 'AI Model' })).not.toBeInTheDocument();
  });

  it('asks to choose a model when none is set yet', async () => {
    storeState.getAiApiKeyStatus.mockResolvedValue({ hasKey: true });
    storeState.listAnthropicModels.mockResolvedValue(CLAUDE_MODELS);

    render(<AiSettingsPanel settings={{ ...CLAUDE_SETTINGS, model: '' }} onUpdateSettings={vi.fn()} />);

    expect(await screen.findByRole('option', { name: '모델을 고르세요' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'AI Model' })).toHaveValue('');
    expect(screen.queryByRole('option', { name: /현재 설정값/ })).not.toBeInTheDocument();
  });

  it('keeps the model as a text field without a saved key', async () => {
    storeState.getAiApiKeyStatus.mockResolvedValue({ hasKey: false });

    render(<AiSettingsPanel settings={CLAUDE_SETTINGS} onUpdateSettings={vi.fn()} />);

    await waitFor(() => expect(storeState.getAiApiKeyStatus).toHaveBeenCalledWith('anthropic'));
    expect(screen.getByRole('textbox', { name: 'AI Model' })).toHaveValue('claude-sonnet-4-5');
    expect(storeState.listAnthropicModels).not.toHaveBeenCalled();
  });

  it('falls back to the text field when the list cannot be fetched', async () => {
    storeState.getAiApiKeyStatus.mockResolvedValue({ hasKey: true });
    storeState.listAnthropicModels.mockRejectedValue(new Error('401'));

    render(<AiSettingsPanel settings={CLAUDE_SETTINGS} onUpdateSettings={vi.fn()} />);

    await waitFor(() => expect(storeState.listAnthropicModels).toHaveBeenCalled());
    expect(screen.getByRole('textbox', { name: 'AI Model' })).toHaveValue('claude-sonnet-4-5');
    expect(screen.queryByRole('combobox', { name: 'AI Model' })).not.toBeInTheDocument();
  });
});
