import { useEffect, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { GenrePreferencePicker } from '../components/profile/GenrePreferencePicker';
import { LoadingSpinner } from '../components/ui/LoadingSpinner';
import { useGenrePreferences, MAX_GENRE_PREFERENCES } from '../hooks/useGenrePreferences';
import { useGenres } from '../hooks/useGenres';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import styles from './Welcome.module.css';

interface LocationState {
  from?: { pathname: string };
}

export default function Welcome() {
  useDocumentTitle('Welcome');
  const navigate = useNavigate();
  const location = useLocation();
  const destination = (location.state as LocationState | null)?.from?.pathname ?? '/';

  const { data: genreTree, isLoading: isGenreTreeLoading } = useGenres();
  const {
    preferences: genrePreferences,
    isLoading: isGenrePrefsLoading,
    update: updateGenrePreferences,
    isUpdating: isSavingGenres,
    updateError: genreUpdateError,
  } = useGenrePreferences();

  const [selectedGenreIds, setSelectedGenreIds] = useState<string[]>([]);

  useEffect(() => {
    if (genrePreferences) {
      setSelectedGenreIds(genrePreferences.map((genre) => genre.id));
    }
  }, [genrePreferences]);

  function handleSave() {
    updateGenrePreferences(selectedGenreIds, {
      onSuccess: () => navigate(destination, { replace: true }),
    });
  }

  return (
    <div className={styles.page}>
      {/* COPY: placeholder, Henry writes final */}
      <h1 className={styles.title}>Welcome to The Drop</h1>
      {/* COPY: placeholder, Henry writes final */}
      <p className={styles.intro}>
        Pick the genres you like and we will use them to suggest events. You can change this later
        in your profile.
      </p>

      {isGenreTreeLoading || isGenrePrefsLoading ? (
        <LoadingSpinner />
      ) : genreTree ? (
        <GenrePreferencePicker
          genres={genreTree}
          selectedIds={selectedGenreIds}
          onChange={setSelectedGenreIds}
          max={MAX_GENRE_PREFERENCES}
        />
      ) : (
        <p className={styles.error}>Couldn&apos;t load genres.</p>
      )}
      {genreUpdateError && (
        <p className={styles.error}>Couldn&apos;t save genre preferences. Try again.</p>
      )}

      <div className={styles.actions}>
        <button
          type="button"
          className={styles.saveButton}
          onClick={handleSave}
          disabled={isSavingGenres || !genreTree || isGenrePrefsLoading}
        >
          {isSavingGenres ? 'Saving...' : 'Save and continue'}
        </button>
        <button
          type="button"
          className={styles.skipButton}
          onClick={() => navigate(destination, { replace: true })}
        >
          Skip for now
        </button>
      </div>

      <Link to="/profile">Set your city in Profile</Link>
    </div>
  );
}
