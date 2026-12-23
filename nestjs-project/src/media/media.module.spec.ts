import { Test } from '@nestjs/testing';
import { MediaModule } from './media.module';
import { MediaService } from './media.service';

describe('MediaModule', () => {
  it('should compile and export MediaService', async () => {
    const module = await Test.createTestingModule({
      imports: [MediaModule],
    }).compile();

    expect(module.get(MediaService)).toBeInstanceOf(MediaService);
  });
});
