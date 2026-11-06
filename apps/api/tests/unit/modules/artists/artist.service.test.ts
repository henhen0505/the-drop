import { DrizzleQueryError } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { artists } from '../../../../src/db/schema/artists';
import { userArtistFollows } from '../../../../src/db/schema/user-event-states';
import { ConflictError, NotFoundError } from '../../../../src/utils/errors';
import { followArtist, unfollowArtist } from '../../../../src/modules/artists/artist.service';
import { db } from '../../../../src/db/client';
import { insertsInto, installFakeDb, updatesOf } from '../../../helpers/fake-db';

vi.mock('../../../../src/db/client', () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    execute: vi.fn(),
    transaction: vi.fn(),
  },
}));

const mockDb = db as unknown as Record<string, unknown>;

describe('followArtist', () => {
  beforeEach(() => vi.clearAllMocks());

  it('inserts the follow and leaves follower_count to the trigger', async () => {
    const createdAt = new Date('2026-01-01T00:00:00Z');
    const { ops } = installFakeDb(mockDb, [[{ createdAt }]]);

    const result = await followArtist('u-1', 'a-1');

    expect(result).toEqual({ artistId: 'a-1', followedAt: createdAt });
    expect(insertsInto(ops, userArtistFollows)).toHaveLength(1);
    expect(updatesOf(ops, artists)).toHaveLength(0);
  });

  it('maps a wrapped unique violation to ConflictError', async () => {
    installFakeDb(mockDb, [], () =>
      Promise.reject(
        new DrizzleQueryError(
          'insert into "user_artist_follows"',
          [],
          Object.assign(new Error('dup'), { code: '23505' }),
        ),
      ),
    );

    await expect(followArtist('u-1', 'a-1')).rejects.toBeInstanceOf(ConflictError);
  });
});

describe('unfollowArtist', () => {
  beforeEach(() => vi.clearAllMocks());

  it('deletes the follow and leaves follower_count to the trigger', async () => {
    const { ops } = installFakeDb(mockDb, [[{ userId: 'u-1', artistId: 'a-1' }]]);

    await unfollowArtist('u-1', 'a-1');

    expect(ops.filter((op) => op.root === 'delete')).toHaveLength(1);
    expect(updatesOf(ops, artists)).toHaveLength(0);
  });

  it('throws NotFoundError when nothing was deleted', async () => {
    const { ops } = installFakeDb(mockDb, [[]]);

    await expect(unfollowArtist('u-1', 'a-1')).rejects.toBeInstanceOf(NotFoundError);
    expect(updatesOf(ops, artists)).toHaveLength(0);
  });
});
