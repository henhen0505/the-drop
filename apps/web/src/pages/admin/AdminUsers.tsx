import { useState } from 'react';
import { Link } from 'react-router-dom';
import type { UserRole } from '@the-drop/types';
import { StatusBadge } from '../../components/admin/StatusBadge';
import { EmptyState } from '../../components/ui/EmptyState';
import { LoadingSpinner } from '../../components/ui/LoadingSpinner';
import { useAdminUsers } from '../../hooks/admin/useAdminUsers';
import { useDebounce } from '../../hooks/useDebounce';
import { useInfiniteScroll } from '../../hooks/useInfiniteScroll';
import styles from './AdminUsers.module.css';

const DEBOUNCE_MS = 300;

// Runtime values can't be imported from '@the-drop/types' (CommonJS build breaks vite build);
// mirrors USER_ROLES in packages/types/src/enums.ts.
const USER_ROLES: UserRole[] = ['USER', 'PROMOTER', 'ADMIN'];

function formatDate(value: string): string {
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }).format(new Date(value));
}

export default function AdminUsers() {
  const [q, setQ] = useState('');
  const [role, setRole] = useState<UserRole | ''>('');
  const debouncedQ = useDebounce(q, DEBOUNCE_MS);

  const { data, isLoading, isError, fetchNextPage, hasNextPage, isFetchingNextPage } =
    useAdminUsers({ q: debouncedQ.trim() || undefined, role: role || undefined });
  const { sentinelRef } = useInfiniteScroll({
    fetchNextPage,
    hasNextPage: hasNextPage ?? false,
    isFetchingNextPage,
  });

  const users = data?.pages.flatMap((page) => page.data) ?? [];

  return (
    <div className={styles.page}>
      <h1 className={styles.title}>Users</h1>

      <div className={styles.filters}>
        <input
          type="text"
          className={styles.searchInput}
          placeholder="Search by email or name"
          aria-label="Search users"
          maxLength={100}
          value={q}
          onChange={(event) => setQ(event.target.value)}
        />
        <select
          className={styles.roleSelect}
          aria-label="Filter by role"
          value={role}
          onChange={(event) => setRole(event.target.value as UserRole | '')}
        >
          <option value="">All roles</option>
          {USER_ROLES.map((value) => (
            <option key={value} value={value}>
              {value}
            </option>
          ))}
        </select>
      </div>

      {isLoading ? (
        <LoadingSpinner />
      ) : isError ? (
        <EmptyState title="Couldn't load users" description="Please try again later." />
      ) : users.length === 0 ? (
        <EmptyState title="No users found" description="Try widening your filters." />
      ) : (
        <>
          <div className={styles.tableScroll}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Email</th>
                  <th>Role</th>
                  <th>Verified</th>
                  <th>Joined</th>
                  <th>Role changed</th>
                </tr>
              </thead>
              <tbody>
                {users.map((user) => (
                  <tr key={user.id}>
                    <td>
                      <Link to={`/admin/users/${user.id}`} className={styles.nameLink}>
                        {user.displayName}
                      </Link>
                    </td>
                    <td>{user.email}</td>
                    <td>
                      <StatusBadge status={user.role} variant="role" />
                    </td>
                    <td>{user.emailVerified ? 'Yes' : 'No'}</td>
                    <td>{formatDate(user.createdAt)}</td>
                    <td>{user.roleChangedAt ? formatDate(user.roleChangedAt) : '-'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {hasNextPage && <div ref={sentinelRef} className={styles.sentinel} />}
          {isFetchingNextPage && <LoadingSpinner size="sm" />}
        </>
      )}
    </div>
  );
}
