import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import { Channel } from '../../channels/entities/channel.entity';

export enum VideoStatus {
  DRAFT = 'draft',
  PROCESSING = 'processing',
  READY = 'ready',
  FAILED = 'failed',
}

/** Only `SYSTEM` failures can be retried; `FILE` means the file itself is unusable. */
export enum VideoFailureType {
  SYSTEM = 'system',
  FILE = 'file',
}

export interface VideoMetadata {
  container: string;
  video_codec: string;
  audio_codec: string | null;
  frame_rate: number | null;
  bit_rate: number | null;
}

@Entity('videos')
@Index(['channel_id', 'status'])
@Index(['status', 'created_at'])
export class Video {
  // The application sets the id: `public_name` and `storage_key` derive from it.
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar', length: 22, unique: true })
  public_name: string;

  @Column({ type: 'uuid' })
  channel_id: string;

  @Column({ type: 'varchar', length: 255 })
  title: string;

  @Column({ type: 'varchar', length: 255 })
  original_filename: string;

  @Column({ type: 'varchar', length: 50 })
  mime_type: string;

  // The pg driver returns bigint as string; video sizes fit safely in a number.
  @Column({
    type: 'bigint',
    transformer: {
      to: (value: number) => value,
      from: (value: string) => Number(value),
    },
  })
  size_bytes: number;

  @Column({ type: 'enum', enum: VideoStatus, default: VideoStatus.DRAFT })
  status: VideoStatus;

  @Column({ type: 'varchar', length: 255 })
  storage_key: string;

  @Column({ type: 'varchar', length: 255, nullable: true })
  thumbnail_key: string | null;

  @Column({ type: 'varchar', length: 1024, nullable: true, select: false })
  upload_id: string | null;

  @Column({ type: 'integer' })
  part_size_bytes: number;

  @Column({ type: 'double precision', nullable: true })
  duration_seconds: number | null;

  @Column({ type: 'integer', nullable: true })
  width: number | null;

  @Column({ type: 'integer', nullable: true })
  height: number | null;

  @Column({ type: 'jsonb', nullable: true })
  metadata: VideoMetadata | null;

  @Column({ type: 'enum', enum: VideoFailureType, nullable: true })
  failure_type: VideoFailureType | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  failure_reason: string | null;

  // The file of a refused video is removed after a while; the row stays.
  @Column({ type: 'timestamp', nullable: true })
  file_removed_at: Date | null;

  @CreateDateColumn()
  created_at: Date;

  @UpdateDateColumn()
  updated_at: Date;

  @ManyToOne(() => Channel, (channel) => channel.videos)
  @JoinColumn({ name: 'channel_id' })
  channel: Channel;
}
