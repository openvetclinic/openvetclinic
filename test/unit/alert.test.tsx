// @vitest-environment jsdom

import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { expect, test } from 'vitest';
import { Alert } from '../../web/ui.js';

test('Alert announces an error and renders nothing when cleared', () => {
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    flushSync(() => root.render(<Alert error="Unable to save" />));
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('Unable to save');

    flushSync(() => root.render(<Alert error="" />));
    expect(container.childElementCount).toBe(0);
  } finally {
    root.unmount();
  }
});
