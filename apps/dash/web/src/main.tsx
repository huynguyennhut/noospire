import { StrictMode, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import './styles.css';
import { I18nProvider } from './i18n';
import { SessionProvider, useSession } from './lib/session';
import { setUnauthorizedHandler } from './lib/api';
import { ToastProvider, Skeleton } from './components/ui';
import { OrgLayout } from './components/Shell';
import { LoginPage, InvitePage, HomePage, SignupPage } from './pages/Auth';
import { OverviewPage } from './pages/Overview';
import { AssetsPage, AssetDetailPage } from './pages/Assets';
import { FindingsPage } from './pages/Findings';
import { SourcesPage } from './pages/Sources';
import { ReportsPage } from './pages/Reports';
import { AuditPage } from './pages/Audit';
import { SettingsPage } from './pages/Settings';
import { ScansPage, ScanRunPage } from './pages/Scans'; // orchestrator
import { AccountSecurityPage, ForgotPasswordPage, ResetPasswordPage, VerifyEmailPage } from './pages/Identity';
import { OnboardingPage } from './pages/Onboarding'; // assets agent (round 3)
import { ScopeReviewPage } from './pages/Ownership'; // assets agent (round 3)
import { AiAskPage } from './pages/AiAsk'; // AI (S6)
import { MonitoringPage } from './pages/Monitoring'; // S5
import { NotificationsPage } from './pages/Notifications'; // S5
import { IntelPage, TasksPage } from './pages/Intel'; // intel agent (S4)
import { PentestPage } from './pages/Pentest'; // pentest checklist (0027)
import { SsoPage } from './pages/Sso'; // unified sign-in

function UnauthorizedBridge() {
  const navigate = useNavigate();
  const location = useLocation();
  const { refresh } = useSession();
  useEffect(() => {
    setUnauthorizedHandler(() => {
      if (location.pathname === '/login' || location.pathname === '/signup' || location.pathname.startsWith('/invite/')) return;
      if (['/verify-email', '/forgot-password', '/reset-password'].includes(location.pathname)) return; // identity: public pages
      void refresh();
      const next = location.pathname + location.search;
      navigate(`/login?expired=1&next=${encodeURIComponent(next)}`, { replace: true });
    });
    return () => setUnauthorizedHandler(null);
  }, [navigate, location, refresh]);
  return null;
}

function Gate({ children }: { children: JSX.Element }) {
  const { me, loading } = useSession();
  const location = useLocation();
  if (loading && !me) return <main className="center-page"><Skeleton rows={4} /></main>;
  if (!me) return <Navigate to={`/login?next=${encodeURIComponent(location.pathname + location.search)}`} replace />;
  return children;
}

function App() {
  return (
    <>
      <UnauthorizedBridge />
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="/sso" element={<SsoPage />} />
        <Route path="/signup" element={<SignupPage />} />
        <Route path="/invite/:token" element={<InvitePage />} />
        <Route path="/verify-email" element={<VerifyEmailPage />} />
        <Route path="/forgot-password" element={<ForgotPasswordPage />} />
        <Route path="/reset-password" element={<ResetPasswordPage />} />
        <Route path="/account/security" element={<Gate><AccountSecurityPage /></Gate>} />
        <Route path="/" element={<Gate><HomePage /></Gate>} />
        <Route path="/o/:orgId" element={<Gate><OrgLayout /></Gate>}>
          <Route index element={<Navigate to="overview" replace />} />
          <Route path="overview" element={<OverviewPage />} />
          <Route path="assets" element={<AssetsPage />} />
          <Route path="assets/scope" element={<ScopeReviewPage />} />
          <Route path="assets/:assetId" element={<AssetDetailPage />} />
          <Route path="onboarding" element={<OnboardingPage />} />
          <Route path="findings" element={<FindingsPage tab="list" />} />
          <Route path="findings/exceptions" element={<FindingsPage tab="exceptions" />} />
          <Route path="findings/review" element={<FindingsPage tab="review" />} />
          <Route path="sources" element={<SourcesPage />} />
          <Route path="scans" element={<ScansPage />} />
          <Route path="scans/:runId" element={<ScanRunPage />} />
          <Route path="ai" element={<AiAskPage />} />
          <Route path="monitoring" element={<MonitoringPage />} />
          <Route path="notifications" element={<NotificationsPage />} />
          <Route path="intel" element={<IntelPage />} />
          <Route path="tasks" element={<TasksPage />} />
          <Route path="pentest" element={<PentestPage />} />
          <Route path="reports" element={<ReportsPage />} />
          <Route path="audit" element={<AuditPage />} />
          <Route path="settings" element={<SettingsPage />} />
          <Route path="*" element={<Navigate to="overview" replace />} />
        </Route>
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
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
