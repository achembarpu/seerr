import type { SmartMediaType } from '@server/lib/smartSearch/types';
import { Column, Entity, JoinColumn, OneToOne, PrimaryColumn } from 'typeorm';
import { User } from './User';

export interface WatchedTitle {
  type: SmartMediaType;
  id: string;
  viewedAt: number;
}

/** A row represents consent for one linked account on one Plex server. */
@Entity()
export class PlexWatchHistory {
  @PrimaryColumn()
  public userId: number;

  @OneToOne(() => User, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'userId' })
  public user: User;

  @Column()
  public plexId: number;

  @Column()
  public serverId: string;

  @Column()
  public revision: string;

  @Column({ type: 'varchar', nullable: true })
  public lastSyncAt: string | null;

  @Column({ default: false })
  public failed: boolean;

  @Column({ default: false })
  public indexWithTmdb: boolean;

  @Column('simple-json')
  public titles: WatchedTitle[];
}
