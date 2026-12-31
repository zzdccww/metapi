import { act, create } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import CaptchaSolverSection from './CaptchaSolverSection.js';

const api = vi.hoisted(() => ({ updateRuntimeSettings: vi.fn(), testCaptchaSolver: vi.fn() }));
vi.mock('../../api.js', () => ({ api }));
vi.mock('../../components/Toast.js', () => ({ useToast: () => ({ error: vi.fn(), success: vi.fn() }) }));

describe('CaptchaSolverSection', () => {
  it('discards draft credentials and sharing consent on destination changes and respects clear requests', async () => {
    const baseUrl = 'https://local.example.com';
    let tree!: ReturnType<typeof create>;
    await act(async () => {
      tree = create(<CaptchaSolverSection
        enabled
        baseUrl={baseUrl}
        apiTokenMasked="****"
        tokenBoundBaseUrl={baseUrl}
        timeoutSec={60}
        useSystemProxy={false}
        allowAuthenticatedProxy
        onSaved={vi.fn()}
      />);
    });
    try {
      const password = tree.root.findByProps({ type: 'password' });
      const checkboxes = tree.root.findAllByProps({ type: 'checkbox' });
      const testButton = tree.root.findAllByType('button')[1];
      act(() => checkboxes[1].props.onChange({ target: { checked: true } }));
      expect(testButton.props.disabled).toBe(true);
      act(() => password.props.onChange({ target: { value: 'draft-value' } }));
      expect(testButton.props.disabled).toBe(false);
      const address = tree.root.findByProps({ value: baseUrl });
      act(() => address.props.onChange({ target: { value: 'https://other.example.com' } }));
      expect(password.props.value).toBe('');
      expect(checkboxes[checkboxes.length - 1].props.checked).toBe(false);
      await act(async () => {
        await testButton.props.onClick();
        await tree.root.findAllByType('button')[0].props.onClick();
      });
      expect(api.testCaptchaSolver).not.toHaveBeenCalled();
      expect(api.updateRuntimeSettings).not.toHaveBeenCalled();
    } finally {
      act(() => tree.unmount());
    }
  });
});
