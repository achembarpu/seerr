import type { SmartMediaType } from '@server/lib/smartSearch/types';
import { Column, Entity, JoinColumn, ManyToOne, PrimaryColumn } from 'typeorm';
import { User } from './User';

@Entity()
export class RecommendationFeedback {
  @PrimaryColumn()
  userId: number;

  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'userId' })
  user: User;

  @PrimaryColumn('varchar')
  mediaType: SmartMediaType;

  @PrimaryColumn()
  tmdbId: number;

  @Column('varchar')
  preference: 'more' | 'less';

  @Column()
  updated: string;
}
