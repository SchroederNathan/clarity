/// <reference types="bun" />
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { createElement, type ReactNode } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { createMemoryKv } from '@/lib/history-store';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const kv = createMemoryKv();
const Page = ({ children }: { children: ReactNode }) => children;
const Input = () => null;
const Option = () => null;
let firstName: string | null;
mock.module('@/services/kv', () => ({ kv }));
mock.module('@clerk/expo', () => ({ useUser: () => ({ user: { firstName } }) }));
mock.module('react-native', () => ({ View: 'View', StyleSheet: { create: (value: unknown) => value } }));
mock.module('@/components/onboarding', () => ({
  OnboardingScreen: Page,
  OnboardingInput: Input,
  ChoiceRow: () => null,
}));
mock.module('@/components/ui', () => ({ OptionCard: Option }));

const { default: Name } = await import('@/components/onboarding/pages/name');
const { default: Priority } = await import('@/components/onboarding/pages/priority');
const { applyRemoteSettings, getSettings, getSettingUpdatedAt, resetSettings } = await import('@/services/settings');
const next = () => {};
let screen: ReactTestRenderer;
const mount = async (Step: typeof Name | typeof Priority) => {
  await act(async () => { screen = create(createElement(Step, { onContinue: next })); });
};
const input = () => screen.root.findByType(Input).props;
const options = () => screen.root.findAllByType(Option);
const selected = () => options().filter(row => row.props.selected).map(row => row.props.accessibilityLabel);
const choose = (label: string) => act(async () => {
  options().find(row => row.props.accessibilityLabel === label)!.props.onSelect();
});
const proceed = () => act(async () => screen.root.findByType(Page).props.onContinue());
beforeEach(() => {
  resetSettings();
  firstName = 'Alex';
});
afterEach(async () => { await act(async () => screen.unmount()); });

test('an untouched name follows restored settings instead of overwriting them with the provider name', async () => {
  await mount(Name);
  expect(input().value).toBe('Alex');
  await act(async () => { applyRemoteSettings({ displayName: 'Avery' }, { displayName: 100 }); });
  expect(input().value).toBe('Avery');
  await proceed();
  expect(getSettings().displayName).toBe('Avery');
});

test('editing beats a late suggestion and a restored name, including keyboard submission', async () => {
  firstName = null;
  await mount(Name);
  await act(async () => input().onChangeText('  Sam  '));
  firstName = 'Alex';
  await act(async () => { applyRemoteSettings({ displayName: 'Avery' }, { displayName: 100 }); });
  expect(input().value).toBe('  Sam  ');
  await act(async () => input().onSubmitEditing());
  expect(getSettings().displayName).toBe('Sam');
});

test('clearing a suggestion stays empty and does not stamp an unanswered name', async () => {
  await mount(Name);
  await act(async () => input().onChangeText(''));
  firstName = 'Avery';
  await act(async () => screen.update(createElement(Name, { onContinue: next })));
  expect(input().value).toBe('');
  await proceed();
  expect(getSettingUpdatedAt('displayName')).toBe(0);
});

test('an untouched priority stays unanswered and can still receive a saved skill', async () => {
  await mount(Priority);
  expect(selected()).toEqual([]);
  await proceed();
  expect(getSettingUpdatedAt('prioritySkill')).toBe(0);
  await act(async () => { applyRemoteSettings({ prioritySkill: 'pace' }, { prioritySkill: 100 }); });
  expect(selected()).toEqual(['Pacing']);
});

test('Not sure yet is an explicit choice even when a saved skill arrives before Continue', async () => {
  await mount(Priority);
  await choose('Not sure yet');
  await act(async () => { applyRemoteSettings({ prioritySkill: 'pace' }, { prioritySkill: 100 }); });
  expect(selected()).toEqual(['Not sure yet']);
  await proceed();
  expect(getSettings().prioritySkill).toBeNull();
  expect(getSettingUpdatedAt('prioritySkill')).toBeGreaterThan(100);
  await choose('Flow');
  expect(selected()).toEqual(['Flow']);
  await proceed();
  expect(getSettings().prioritySkill).toBe('fluency');
});
