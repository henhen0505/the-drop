import { Navigate, Route, Routes } from 'react-router-dom';
import { AdminLayout } from './components/admin/AdminLayout';
import { PageLayout } from './components/layout/PageLayout';
import { AdminRoute, ProtectedRoute } from './hooks/useAuth';
import AdminArtistForm from './pages/admin/AdminArtistForm';
import AdminArtists from './pages/admin/AdminArtists';
import AdminDedupReview from './pages/admin/AdminDedupReview';
import AdminEventForm from './pages/admin/AdminEventForm';
import AdminEventReports from './pages/admin/AdminEventReports';
import AdminEvents from './pages/admin/AdminEvents';
import AdminPromoterApplications from './pages/admin/AdminPromoterApplications';
import AdminReports from './pages/admin/AdminReports';
import AdminSubmissions from './pages/admin/AdminSubmissions';
import AdminSyncStatus from './pages/admin/AdminSyncStatus';
import AdminUserDetail from './pages/admin/AdminUserDetail';
import AdminUsers from './pages/admin/AdminUsers';
import AdminVenueForm from './pages/admin/AdminVenueForm';
import AdminVenues from './pages/admin/AdminVenues';
import ArtistProfile from './pages/ArtistProfile';
import EventDetail from './pages/EventDetail';
import EventDiscovery from './pages/EventDiscovery';
import ForgotPassword from './pages/ForgotPassword';
import GuidePage from './pages/GuidePage';
import Guides from './pages/Guides';
import Home from './pages/Home';
import Login from './pages/Login';
import MyRaves from './pages/MyRaves';
import MyReports from './pages/MyReports';
import NotFound from './pages/NotFound';
import Notifications from './pages/Notifications';
import Profile from './pages/Profile';
import PromoterApply from './pages/PromoterApply';
import Register from './pages/Register';
import ResetPassword from './pages/ResetPassword';
import SearchResults from './pages/SearchResults';
import SignInCode from './pages/SignInCode';
import SubmitEvent from './pages/SubmitEvent';
import VenueProfile from './pages/VenueProfile';
import Welcome from './pages/Welcome';

function App() {
  return (
    <Routes>
      <Route path="/login" element={<Login />} />
      <Route path="/register" element={<Register />} />
      <Route path="/forgot-password" element={<ForgotPassword />} />
      <Route path="/reset-password" element={<ResetPassword />} />
      <Route path="/sign-in-code" element={<SignInCode />} />
      <Route path="/" element={<PageLayout />}>
        <Route index element={<Home />} />
        <Route path="events" element={<EventDiscovery />} />
        <Route path="events/:slug" element={<EventDetail />} />
        <Route path="search" element={<SearchResults />} />
        <Route path="guides" element={<Guides />} />
        <Route path="guides/:slug" element={<GuidePage />} />
        <Route path="artists/:slug" element={<ArtistProfile />} />
        <Route path="venues/:slug" element={<VenueProfile />} />
        <Route
          path="my-raves"
          element={
            <ProtectedRoute>
              <MyRaves />
            </ProtectedRoute>
          }
        />
        <Route
          path="my-reports"
          element={
            <ProtectedRoute>
              <MyReports />
            </ProtectedRoute>
          }
        />
        <Route
          path="submit"
          element={
            <ProtectedRoute>
              <SubmitEvent />
            </ProtectedRoute>
          }
        />
        <Route
          path="profile"
          element={
            <ProtectedRoute>
              <Profile />
            </ProtectedRoute>
          }
        />
        <Route
          path="promoter/apply"
          element={
            <ProtectedRoute>
              <PromoterApply />
            </ProtectedRoute>
          }
        />
        <Route
          path="welcome"
          element={
            <ProtectedRoute>
              <Welcome />
            </ProtectedRoute>
          }
        />
        <Route
          path="notifications"
          element={
            <ProtectedRoute>
              <Notifications />
            </ProtectedRoute>
          }
        />
      </Route>
      <Route
        path="/admin"
        element={
          <AdminRoute>
            <AdminLayout />
          </AdminRoute>
        }
      >
        <Route index element={<Navigate to="events" replace />} />
        <Route path="events" element={<AdminEvents />} />
        <Route path="events/new" element={<AdminEventForm />} />
        <Route path="events/:id/edit" element={<AdminEventForm />} />
        <Route path="artists" element={<AdminArtists />} />
        <Route path="artists/new" element={<AdminArtistForm />} />
        <Route path="artists/:id/edit" element={<AdminArtistForm />} />
        <Route path="venues" element={<AdminVenues />} />
        <Route path="venues/new" element={<AdminVenueForm />} />
        <Route path="venues/:id/edit" element={<AdminVenueForm />} />
        <Route path="submissions" element={<AdminSubmissions />} />
        <Route path="users" element={<AdminUsers />} />
        <Route path="users/:id" element={<AdminUserDetail />} />
        <Route path="promoter-applications" element={<AdminPromoterApplications />} />
        <Route path="dedup" element={<AdminDedupReview />} />
        <Route path="reports" element={<AdminReports />} />
        <Route path="reports/:eventId" element={<AdminEventReports />} />
        <Route path="sync" element={<AdminSyncStatus />} />
      </Route>
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}

export default App;
