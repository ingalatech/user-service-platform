import { describe, expect, it } from 'vitest';
import { createApp } from '../../app.js';

describe('retired anonymous Administrator bootstrap paths', () => {
  it.each(['/v1/admin/auth/bootstrap', '/v1/auth/admin/bootstrap'])(
    'does not register %s',
    async (path) => {
      const response = await createApp().request(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Anonymous Administrator',
          email: 'must-not-create@example.com',
          password: 'Correct-horse-41',
        }),
      });
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ code: 'not-found' });
    },
  );
});
