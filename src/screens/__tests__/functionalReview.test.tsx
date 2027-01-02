import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeIntake, makeWorkoutPlan } from '../../test/workoutFixtures.ts';
import { buildFreeCopyPastePrompt } from '../../plans/promptBuilder.ts';
import { FreeCopyPasteScreen } from '../FreeCopyPasteScreen.tsx';
import { IntakeWizardScreen } from '../IntakeWizardScreen.tsx';

const store = vi.hoisted(() => ({ saveDraftStep: vi.fn(), stagePreviewBlueprint: vi.fn() }));
vi.mock('../../state/appStore.tsx', () => ({
  useAppStore: () => ({ ...store, profile: { intake: makeIntake() } }),
}));

const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const change = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe('Setup measurements', () => {
  it.each(['Height cm', 'Weight kg'])('allows clearing %s without saving a substitute', (label) => {
    render(<IntakeWizardScreen />);
    click('Continue');
    click('metric');
    store.saveDraftStep.mockClear();
    change(label, '');
    expect(screen.getByLabelText(label)).toHaveValue(null);
    click('Continue');
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(store.saveDraftStep).not.toHaveBeenCalled();
    change(label, label === 'Weight kg' ? '77.5' : '172');
    click('Continue');
    expect(screen.getByText('Primary goal')).toBeInTheDocument();
    expect(store.saveDraftStep).toHaveBeenLastCalledWith(expect.objectContaining(
      label === 'Weight kg' ? { weightKg: 77.5 } : { heightCm: 172 }
    ));
  });

  it.each(['12', '', '-1', '2.5'])('rejects invalid inches "%s" before saving', (inches) => {
    render(<IntakeWizardScreen />);
    click('Continue');
    change('Height inches', inches);
    click('Continue');
    expect(screen.getByRole('alert')).toHaveTextContent(/inches/i);
    expect(store.saveDraftStep).not.toHaveBeenCalled();
    change('Height inches', '0');
    click('Continue');
    expect(screen.getByText('Primary goal')).toBeInTheDocument();
  });

  it('can return from imperial at the lower metric limits without rounding outside the allowed range', () => {
    render(<IntakeWizardScreen />);
    click('Continue');
    click('metric');
    change('Height cm', '100');
    change('Weight kg', '30');
    click('imperial');
    click('metric');
    expect(screen.getByLabelText('Weight kg')).toHaveValue(30);
    expect(screen.getByLabelText('Height cm')).toHaveValue(100);
  });

  it('keeps exact metric values across a display change and an unrelated edit', () => {
    render(<IntakeWizardScreen />);
    click('Continue');
    click('metric');
    change('Weight kg', '77.5');
    click('imperial');
    change('Height inches', '8');
    click('metric');
    expect(screen.getByLabelText('Weight kg')).toHaveValue(77.5);
    expect(screen.getByLabelText('Height cm')).toHaveValue(173);
  });
});

describe('Workout prompt and import', () => {
  it('offers the actual prompt for manual copying when there is no clipboard', async () => {
    vi.stubGlobal('navigator', {});
    render(<FreeCopyPasteScreen />);
    click('1. Copy Prompt');
    expect(await screen.findByLabelText('Workout prompt')).toHaveValue(buildFreeCopyPastePrompt(makeIntake()));
    expect(screen.queryByText(/Prompt copied/)).toBeNull();
  });

  it('shows a blocked fix prompt and removes it when the reply changes', async () => {
    vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockRejectedValue(new Error()) } });
    render(<FreeCopyPasteScreen />);
    change('AI Workout Text', 'incomplete workout');
    click('Import Text');
    click('Copy Fix Prompt');
    expect((await screen.findByLabelText<HTMLTextAreaElement>('Fix prompt')).value).toContain('incomplete workout');
    change('AI Workout Text', 'new draft');
    expect(screen.queryByLabelText('Fix prompt')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('confirms a successful clipboard write', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    render(<FreeCopyPasteScreen />);
    click('1. Copy Prompt');
    expect(await screen.findByText(/Prompt copied/)).toBeInTheDocument();
    expect(writeText).toHaveBeenCalledWith(buildFreeCopyPastePrompt(makeIntake()));
    expect(screen.queryByLabelText('Workout prompt')).toBeNull();
  });

  it('ignores a late clipboard result after manual edits', async () => {
    let finish!: (value: string) => void;
    const pending = new Promise<string>((resolve) => { finish = resolve; });
    vi.stubGlobal('navigator', { clipboard: { readText: () => pending } });
    render(<FreeCopyPasteScreen />);
    click('Paste from Clipboard');
    change('AI Workout Text', 'new draft');
    await act(async () => { finish('older clipboard text'); });
    expect(screen.getByLabelText('AI Workout Text')).toHaveValue('new draft');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps typed text when a selected workout file cannot be read', async () => {
    const { container } = render(<FreeCopyPasteScreen />);
    change('AI Workout Text', 'draft');
    const file = new File(['plan'], 'plan.json');
    Object.defineProperty(file, 'text', { value: async () => { throw new Error('read failed'); } });
    fireEvent.change(container.querySelector('input[type=file]')!, { target: { files: [file] } });
    expect(await screen.findByRole('alert')).toHaveTextContent(/could not read/i);
    expect(screen.getByLabelText('AI Workout Text')).toHaveValue('draft');
    expect(store.stagePreviewBlueprint).not.toHaveBeenCalled();
  });

  it('retains the reply for retry if a valid preview cannot be saved', async () => {
    const plan = makeWorkoutPlan('Try again');
    const text = JSON.stringify({
      programName: plan.programName,
      phases: [1, 3].map((startWeek) => ({
        startWeek, endWeek: startWeek + 1, phaseName: 'Phase ' + startWeek,
        sessions: plan.weeks[startWeek - 1].sessions.map(({ dayNumber, focusLabel, exercises }) => ({
          dayNumber, focusLabel,
          exercises: exercises.map(({ name, sets, repRange, restSeconds, progressionNote }) =>
            ({ name, sets: sets + 1, repRange, restSeconds, progressionNote })),
        })),
      })),
    });
    store.stagePreviewBlueprint.mockRejectedValueOnce(new Error('storage'));
    render(<FreeCopyPasteScreen />);
    change('AI Workout Text', text);
    click('Import Text');
    expect(await screen.findByRole('alert')).toHaveTextContent(/save.*preview/i);
    expect(screen.getByLabelText('AI Workout Text')).toHaveValue(text);
    click('Import Text');
    expect(store.stagePreviewBlueprint).toHaveBeenCalledTimes(2);
  });
});
