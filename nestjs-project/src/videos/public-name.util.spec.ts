import { randomUUID } from 'node:crypto';
import { toPublicName } from './public-name.util';

describe('toPublicName', () => {
  it('should encode a known UUID', () => {
    expect(toPublicName('00000000-0000-0000-0000-000000000000')).toBe(
      'A'.repeat(22),
    );
    expect(toPublicName('ffffffff-ffff-ffff-ffff-ffffffffffff')).toBe(
      `${'_'.repeat(21)}w`,
    );
  });

  it('should always return 22 URL-safe characters', () => {
    for (let i = 0; i < 1000; i++) {
      expect(toPublicName(randomUUID())).toMatch(/^[A-Za-z0-9_-]{22}$/);
    }
  });

  it('should keep the whole UUID, so different ids never collide', () => {
    const uuid = randomUUID();

    const decoded = Buffer.from(toPublicName(uuid), 'base64url').toString(
      'hex',
    );

    expect(decoded).toBe(uuid.replaceAll('-', ''));
  });
});
