import { PlatformPage } from './pages/Platform';
import { RequestsPage } from './pages/Requests';
import { BotFleetPage } from './pages/BotFleet';
import { StrictMode, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import './styles.css';
import { I18nProvider } from './i18n';
import { SessionProvider, useSession } from './lib/session';
import { setUnauthorizedHandler } from './lib/api';
import { ToastProvider, Skeleton, ErrorState } from './components/ui';
import { AdminLayout } from './components/Shell';
import { LoginPage } from './pages/Login';
import { OverviewPage } from './pages/Overview';
import { OrgsPage } from './pages/Orgs';
import { OrgDetailPage } from './pages/OrgDetail';
import { UsersPage } from './pages/Users';
import { AuditPage } from './pages/Audit';
import { SystemPage } from './pages/System';
import { EnginesPage, EngineDetailPage, RunnersPage, JobsPage } from './pages/Engines'; // orchestrator
import { MfaPage } from './pages/Mfa';
import { SecurityPage } from './pages/Security';
import { MailOutboxPage } from './pages/MailOutbox';
import { StepUpHost } from './components/StepUp';
import { IntelPage } from './pages/Intel'; // intel agent (S4)
import { SsoPage } from './pages/Sso'; // unified sign-in

function UnauthorizedBridge() {
  const navigate = useNavigate();
  const location = useLocation();
  const { refresh } = useSession();
  useEffect(() => {
    setUnauthorizedHandler(() => {
      if (location.pathname === '/login' || location.pathname === '/mfa' || location.pathname === '/sso') return;
      void refresh();
      const next = location.pathname + location.search;
      navigate(`/login?expired=1&next=${encodeURIComponent(next)}`, { replace: true });
    });
    return () => setUnauthorizedHandler(null);
  }, [navigate, location, refresh]);
  return null;
}

function Gate({ children }: { children: JSX.Element }) {
  const { admin, mfa, loading, error, refresh } = useSession();
  const location = useLocation();
  if (loading && !admin) return <main className="center-page"><Skeleton rows={4} /></main>;
  if (!admin && error) return <main className="center-page"><ErrorState error={error} onRetry={() => void refresh()} /></main>;
  if (!admin) return <Navigate to={`/login?next=${encodeURIComponent(location.pathname + location.search)}`} replace />;
  // identity: a password-only session must finish (or enrol) MFA first.
  if (mfa && !mfa.verified && !mfa.optional) return <Navigate to={`/mfa?next=${encodeURIComponent(location.pathname + location.search)}`} replace />;
  return children;
}

function App() {
  return (
    <>
      <UnauthorizedBridge />
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="/mfa" element={<MfaPage />} />
        <Route path="/sso" element={<SsoPage />} />
        <Route element={<Gate><AdminLayout /></Gate>}>
          <Route path="/" element={<OverviewPage />} />
          <Route path="/orgs" element={<OrgsPage />} />
          <Route path="/orgs/:orgId" element={<OrgDetailPage />} />
          <Route path="/users" element={<UsersPage />} />
          <Route path="/audit" element={<AuditPage />} />
          <Route path="/system" element={<SystemPage />} />
          <Route path="/engines" element={<EnginesPage />} />
          <Route path="/engines/:engineId" element={<EngineDetailPage />} />
          <Route path="/runners" element={<RunnersPage />} />
          <Route path="/jobs" element={<JobsPage />} />
          <Route path="/security" element={<SecurityPage />} />
          <Route path="/mail-outbox" element={<MailOutboxPage />} />
          <Route path="/intel" element={<IntelPage />} />
          <Route path="/bot" element={<BotFleetPage />} />
          <Route path="/requests" element={<RequestsPage />} />
          <Route path="/platform" element={<PlatformPage />} />
        </Route>
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
      <StepUpHost />
    </>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <I18nProvider>
      <ToastProvider>
        <BrowserRouter>
          <SessionProvider>
            <App />
          </SessionProvider>
        </BrowserRouter>
      </ToastProvider>
    </I18nProvider>
  </StrictMode>,
);
