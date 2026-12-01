import { useEffect, useState, type FormEvent } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { Eye, EyeOff, Sun, Moon, ArrowRight, Loader2 } from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { useApp } from '../../context/AppContext';
import { Brand, BrandMark } from '../../components/portal/Brand';

export default function LoginPage() {
  const { login } = useAuth(), app = useApp(), navigate = useNavigate(), location = useLocation();
  const [username, setUsername] = useState(''), [password, setPassword] = useState(''), [showPassword, setShowPassword] = useState(false), [error, setError] = useState(''), [loading, setLoading] = useState(false);
  useEffect(() => { document.title = '登入 · Agent Bot'; }, []);
  const requested = (location.state as { from?: string } | null)?.from;
  const from = requested?.startsWith('/') && !requested.startsWith('//') ? requested : '/';
  const submit = async (event: FormEvent) => {
    event.preventDefault(); if (loading || !username.trim() || !password) return;
    setError(''); setLoading(true);
    try { await login(username.trim(), password); navigate(from, { replace: true }); }
    catch (reason) { setError(reason instanceof Error ? reason.message : '登入失敗，請稍後再試。'); }
    finally { setLoading(false); }
  };
  return <div className="agent-bot-login"><header className="ab-login-header"><Brand /><button type="button" className="ab-icon-button" onClick={app.toggleTheme} aria-label={app.theme === 'dark' ? '切換明亮主題' : '切換深色主題'}>{app.theme === 'dark' ? <Sun size={18} /> : <Moon size={18} />}</button></header>
    <main className="ab-login-main">
      <div className="ab-login-content">
        <div className="ab-login-mark">
          <BrandMark size={46} />
          </div><h1>登入 Agent Bot</h1>
      <form className="ab-login-form" onSubmit={event => void submit(event)}><label htmlFor="ab-username">帳號</label><input id="ab-username" name="username" autoComplete="username" autoFocus required disabled={loading} value={username} onChange={event => setUsername(event.target.value)} placeholder="輸入你的帳號" /><label htmlFor="ab-password">密碼</label><div className="ab-login-password"><input id="ab-password" name="password" type={showPassword ? 'text' : 'password'} autoComplete="current-password" required disabled={loading} value={password} onChange={event => setPassword(event.target.value)} placeholder="輸入密碼" /><button type="button" className="ab-icon-button" disabled={loading} aria-label={showPassword ? '隱藏密碼' : '顯示密碼'} aria-pressed={showPassword} onClick={() => setShowPassword(value => !value)}>{showPassword ? <EyeOff size={16} /> : <Eye size={16} />}</button></div>{error && <p role="alert" className="ab-login-error">{error}</p>}<button type="submit" className="ab-login-submit" disabled={loading}>{loading ? <><Loader2 size={16} className="animate-spin" />登入中…</> : <>登入<ArrowRight size={15} /></>}</button></form>
    </div></main><footer className="ab-login-footer">Agent Bot · 代理人協作工作空間</footer>
  </div>;
}
