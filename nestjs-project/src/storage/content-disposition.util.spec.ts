import { attachmentDisposition } from './content-disposition.util';

describe('attachmentDisposition', () => {
  it('should keep accents and spaces, with a plain fallback', () => {
    expect(attachmentDisposition('Férias na praia.mp4')).toBe(
      `attachment; filename="Ferias na praia.mp4"; filename*=UTF-8''F%C3%A9rias%20na%20praia.mp4`,
    );
  });

  it('should not let the filename break out of the header', () => {
    const header = attachmentDisposition('a"; b\\\r\nX-Evil: 1\'(*).mp4');

    expect(header).toBe(
      `attachment; filename="a_; b___X-Evil: 1'(*).mp4"; filename*=UTF-8''a%22%3B%20b%5C%0D%0AX-Evil%3A%201%27%28%2A%29.mp4`,
    );
  });
});
