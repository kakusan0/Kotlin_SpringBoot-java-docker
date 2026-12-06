import { AuthUser } from "./types";
import { hasRole } from "./security";
import { renderTimesheetMonthFragment } from "./generated/timesheet-fragment";

export function escapeHtml(val: unknown): string {
  if (val == null) return "";
  return String(val)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderCommonHead(
  title: string,
  csrfToken: string,
  assetVersion: string,
  description = "シンプルな管理用ダッシュボード。ツールの選択とコンテンツ表示を提供します。"
): string {
  const v = encodeURIComponent(assetVersion);
  return `<head>
    <meta content="width=device-width, initial-scale=1" name="viewport"/>
    <meta charset="UTF-8"/>
    <meta name="description" content="${escapeHtml(description)}"/>
    <meta name="_csrf" content="${escapeHtml(csrfToken)}"/>
    <meta name="_csrf_header" content="X-XSRF-TOKEN"/>
    <link rel="icon" href="/favicon.ico" type="image/x-icon"/>
    <link rel="icon" href="/favicon.svg" type="image/svg+xml"/>
    <link rel="stylesheet" href="/webjars/bootstrap/5.3.8/css/bootstrap.min.css"/>
    <link rel="stylesheet" href="/webjars/bootstrap-icons/1.13.1/font/bootstrap-icons.min.css"/>
    <link rel="stylesheet" href="/css/style.css?v=${v}"/>
    <link rel="stylesheet" href="/css/timesheet.css?v=${v}"/>
    <script defer src="/webjars/bootstrap/5.3.8/js/bootstrap.bundle.min.js"></script>
    <script defer src="/js/session-timeout.js?v=${v}"></script>
    <script defer src="/js/pwgen.js?v=${v}"></script>
    <script defer src="/js/main.js?v=${v}"></script>
    <script defer src="/js/passkey.js?v=${v}"></script>
    <title>${escapeHtml(title)}</title>
</head>`;
}

function renderToolsListFragment(isAuthenticated: boolean): string {
  return `<div>
    <div class="container-fluid">
        <h2 class="mb-4">ツール</h2>
        <div class="text-center text-muted mt-5">
            <i class="bi bi-grid-3x3-gap fs-1 d-block mb-3 text-secondary"></i>
            <p>利用可能なツール:</p>
            <div class="d-flex justify-content-center flex-column gap-2 align-items-center">
                <a class="btn btn-primary" href="/tools/password">
                    <i class="bi bi-key me-1"></i>パスワード生成ツール
                </a>
                ${
                  isAuthenticated
                    ? `<a class="btn btn-outline-primary" href="/tools/passkey">
                    <i class="bi bi-fingerprint me-1"></i>パスキー管理
                </a>`
                    : ""
                }
            </div>
        </div>
    </div>
</div>`;
}

function renderPasswordGenerationFragment(): string {
  return `<div style="display:flex;align-items:center;justify-content:center;padding:18px;box-sizing:border-box;">
    <div class="compact-pwgen" style="width:360px;max-width:95vw;">
        <div class="d-flex align-items-center justify-content-between mb-2">
            <strong style="font-size:0.95rem">パスワード生成</strong>
            <div style="font-size:0.85rem;color:#6c757d">長さ: <span id="length-value">12</span></div>
        </div>
        <input aria-label="パスワード長" class="form-range mb-2" id="length" max="64" min="4" name="length"
               title="パスワード長" type="range" value="12">
        <div class="d-flex align-items-center gap-2 mb-2" style="font-size:0.85rem;flex-wrap:wrap">
            <button aria-pressed="true" class="opt-btn" data-checked="ON" id="use-lower" role="switch" tabindex="0" type="button">小文字</button>
            <button aria-pressed="true" class="opt-btn" data-checked="ON" id="use-upper" role="switch" tabindex="0" type="button">大文字</button>
            <button aria-pressed="true" class="opt-btn" data-checked="ON" id="use-num" role="switch" tabindex="0" type="button">数字</button>
            <button aria-pressed="true" class="opt-btn" data-checked="ON" id="use-symbol" role="switch" tabindex="0" type="button">記号</button>
        </div>
        <div class="d-flex gap-2 mb-2">
            <button class="btn btn-sm btn-primary flex-grow-1" id="generate-btn">生成</button>
        </div>
        <div id="pwgen-result" style="display:none;">
            <div class="d-flex align-items-start">
                <input aria-label="生成されたパスワード" class="form-control" id="generated-password" readonly
                       style="flex:1;font-size:0.95rem;padding:6px" title="生成されたパスワード" type="password">
                <div class="d-flex flex-column ms-2" style="gap:6px;">
                    <button aria-label="コピー" class="btn btn-sm btn-outline-secondary" id="copy-btn" style="white-space:nowrap;" type="button">コピー</button>
                    <button aria-label="表示切替" class="btn btn-sm btn-outline-secondary" id="show-hide-btn" type="button">表示</button>
                </div>
            </div>
            <div class="d-flex align-items-center mt-2" style="gap:8px">
                <div class="progress flex-grow-1" style="height:8px;">
                    <div class="progress-bar" id="pw-strength" role="progressbar" style="width:0"></div>
                </div>
                <div id="pw-strength-label" style="font-size:0.85rem;width:86px;text-align:right;color:#6c757d"></div>
            </div>
        </div>
    </div>
</div>`;
}

function renderPasskeyToolsFragment(currentUserName: string | null): string {
  const userJson = JSON.stringify(currentUserName);
  return `<div>
    <div class="container-fluid">
        <h2 class="mb-4">パスキー (WebAuthn)</h2>
        <div class="row g-3">
            <div class="col-12">
                <div class="card shadow-sm">
                    <div class="card-body">
                        <h5 class="card-title">登録（パスキーを追加）</h5>
                        <p class="text-muted small mb-3">現在ログイン中のユーザー名でパスキーを登録します。</p>
                        <p class="small">現在のユーザー: <span id="passkeyCurrentUser">${escapeHtml(
                          currentUserName ?? "未ログイン"
                        )}</span></p>
                        <button class="btn btn-primary w-100" id="btnPasskeyRegister" ${
                          currentUserName ? "" : "disabled"
                        }>
                            <i class="bi bi-shield-plus me-1"></i>パスキーを登録
                        </button>
                        <div class="mt-3 small text-muted" id="registerStatus"></div>
                    </div>
                </div>
            </div>
        </div>
        ${
          currentUserName
            ? `<div class="row g-3 mt-3">
            <div class="col-12">
                <div class="card shadow-sm">
                    <div class="card-body">
                        <h5 class="card-title">登録済みパスキー一覧</h5>
                        <p class="text-muted small mb-3">このユーザーに登録されているパスキーです。無効なパスキーは削除してください。</p>
                        <div id="credentialsList"><div class="text-muted">読み込み中...</div></div>
                        <button class="btn btn-outline-secondary btn-sm mt-3" id="btnRefreshCredentials">
                            <i class="bi bi-arrow-clockwise me-1"></i>一覧を更新
                        </button>
                    </div>
                </div>
            </div>
        </div>`
            : ""
        }
    </div>
    <script>
        (function () {
            const currentUserName = ${userJson};
            if (!currentUserName) return;
            const listEl = document.getElementById('credentialsList');
            const refreshBtn = document.getElementById('btnRefreshCredentials');
            async function loadCredentials() {
                if (!listEl) return;
                listEl.innerHTML = '<div class="text-muted">読み込み中...</div>';
                try {
                    const res = await fetch('/api/webauthn/credentials?username=' + encodeURIComponent(currentUserName));
                    if (!res.ok) throw new Error('取得失敗');
                    const data = await res.json();
                    const creds = data.credentials || [];
                    if (creds.length === 0) {
                        listEl.innerHTML = '<div class="text-muted">登録済みのパスキーはありません。</div>';
                        return;
                    }
                    listEl.innerHTML = creds.map(c => \`
                    <div class="d-flex align-items-center justify-content-between border-bottom py-2" data-id="\${c.id}">
                        <div>
                            <span class="badge \${c.isValid ? 'bg-success' : 'bg-danger'} me-2">\${c.isValid ? '有効' : '無効'}</span>
                            <small class="text-muted">\${c.createdAt ? new Date(c.createdAt).toLocaleString() : '不明'}</small>
                            <br><code class="small">\${c.credentialId.substring(0, 20)}...</code>
                        </div>
                        <button class="btn btn-outline-danger btn-sm btn-delete-cred" data-id="\${c.id}">
                            <i class="bi bi-trash"></i> 削除
                        </button>
                    </div>\`).join('');
                    listEl.querySelectorAll('.btn-delete-cred').forEach(btn => {
                        btn.addEventListener('click', async (e) => {
                            const id = e.currentTarget.dataset.id;
                            if (!confirm('このパスキーを削除しますか？')) return;
                            try {
                                const delRes = await fetch('/api/webauthn/credentials/' + id + '?username=' + encodeURIComponent(currentUserName), { method: 'DELETE' });
                                if (!delRes.ok) {
                                    const err = await delRes.json().catch(() => ({}));
                                    throw new Error(err.message || '削除失敗');
                                }
                                loadCredentials();
                            } catch (err) {
                                alert('削除エラー: ' + err.message);
                            }
                        });
                    });
                } catch (err) {
                    listEl.innerHTML = '<div class="text-danger">エラー: ' + err.message + '</div>';
                }
            }
            if (refreshBtn) refreshBtn.addEventListener('click', loadCredentials);
            loadCredentials();
        })();
    </script>
</div>`;
}

export interface MainPageOptions {
  requestPath: string;
  currentScreen: string;
  currentScreenPath: "toolsList" | "passwordGeneration" | "passkeyTools" | "timesheetMonth";
  user: AuthUser | null;
  csrfToken: string;
  assetVersion: string;
  yearMonthValue?: string;
  showLoginModal?: boolean;
  loginMessage?: string | null;
  loginError?: string | null;
  loginUsername?: string | null;
  errorMessage?: string | null;
}

export function renderMainPage(opts: MainPageOptions): string {
  const isAuthenticated = opts.user != null;
  const isUniss = hasRole(opts.user, "UNISS");
  const isAdmin = hasRole(opts.user, "ADMIN");
  const isTimesheet = opts.currentScreenPath === "timesheetMonth";

  let screenBody = "";
  if (opts.currentScreenPath === "toolsList") {
    screenBody = renderToolsListFragment(isAuthenticated);
  } else if (opts.currentScreenPath === "passwordGeneration") {
    screenBody = renderPasswordGenerationFragment();
  } else if (opts.currentScreenPath === "passkeyTools") {
    screenBody = renderPasskeyToolsFragment(opts.user?.username ?? null);
  } else if (opts.currentScreenPath === "timesheetMonth") {
    screenBody = renderTimesheetMonthFragment(
      opts.yearMonthValue ?? "",
      opts.user?.username ?? "user1",
      opts.assetVersion
    );
  }

  return `<!DOCTYPE html>
<html lang="ja">
${renderCommonHead(opts.currentScreen || "メインページ", opts.csrfToken, opts.assetVersion)}
<body>
<header class="header">
    <div class="d-flex align-items-center h-100 px-3 px-md-5 position-relative">
        <div>
            <button aria-controls="sidebarMenu" aria-label="メニューを開く" class="btn btn-primary d-md-none border-0"
                    data-bs-target="#sidebarMenu" data-bs-toggle="offcanvas" type="button">
                <i class="bi bi-list"></i>
            </button>
            <button aria-label="サイドバーを開閉" class="btn btn-primary d-none d-md-block border-0"
                    id="pcSidebarToggle" type="button">
                <i class="bi bi-list"></i>
            </button>
        </div>
        <div class="position-absolute top-50 start-50 translate-middle d-flex align-items-center">
            <h1 class="h5 mb-0 fw-bold text-dark" id="currentScreenTitle">${escapeHtml(
              opts.currentScreen || "ホーム"
            )}</h1>
        </div>
        <div class="position-absolute top-50 end-0 translate-middle-y pe-3 d-flex align-items-center gap-3">
            <div class="d-flex align-items-center gap-1" id="headerTotalWorkingContainer"
                 style="${isTimesheet ? "display: flex !important;" : "display: none !important;"}">
                <span class="badge bg-success fs-6" id="headerTotalWorkingDisplay">--</span>
            </div>
            ${
              isAuthenticated
                ? `<form action="/logout" class="m-0" method="post">
                <input name="_csrf" value="${escapeHtml(opts.csrfToken)}" type="hidden">
                <button class="btn btn-outline-danger btn-sm" type="submit">
                    <i class="bi bi-box-arrow-right"></i>
                    <span class="d-none d-md-inline ms-1">ログアウト</span>
                </button>
            </form>`
                : `<button class="btn btn-primary btn-sm" data-bs-target="#loginModal" data-bs-toggle="modal"
                    id="loginOpenBtn" type="button">
                <i class="bi bi-box-arrow-in-right"></i>
                <span class="d-none d-md-inline ms-1">ログイン</span>
            </button>`
            }
        </div>
    </div>
</header>

<div aria-labelledby="sidebarMenuLabel" class="offcanvas offcanvas-start offcanvas-md" id="sidebarMenu" tabindex="-1">
    <div class="offcanvas-body p-0">
        <ul class="nav flex-column">
            <li class="nav-item">
                <a class="nav-link text-dark${opts.requestPath.startsWith("/tools") ? " active" : ""}" href="/tools">
                    <i class="bi bi-grid-3x3-gap"></i>
                    <span>ツール</span>
                </a>
            </li>
            ${
              isUniss
                ? `<li class="nav-item">
                <a class="nav-link text-dark${opts.requestPath.startsWith("/timesheet") ? " active" : ""}" href="/timesheet">
                    <i class="bi bi-calendar3"></i>
                    <span>勤務表</span>
                </a>
            </li>`
                : ""
            }
            ${
              isAdmin
                ? `<li class="nav-item">
                <a class="nav-link text-dark${opts.requestPath.startsWith("/manage") ? " active" : ""}" href="/manage">
                    <i class="bi bi-tools"></i>
                    <span>管理</span>
                </a>
            </li>`
                : ""
            }
        </ul>
    </div>
</div>

<main class="main-content ${isTimesheet ? "p-0" : "p-4"}">
    <div class="container-fluid${isTimesheet ? " p-0" : ""}">
        ${
          opts.errorMessage
            ? `<div class="mb-3"><div class="alert alert-danger">${escapeHtml(
                opts.errorMessage
              )}</div></div>`
            : ""
        }
        ${screenBody}
    </div>
</main>

<div aria-hidden="true" class="modal fade" data-bs-backdrop="static" data-bs-keyboard="false" id="globalLoadingModal" tabindex="-1">
    <div class="modal-dialog modal-dialog-centered modal-sm">
        <div class="modal-content text-center py-4">
            <div class="modal-body">
                <div class="spinner-border text-primary mb-3" role="status" style="width: 3rem; height: 3rem;">
                    <span class="visually-hidden">読み込み中...</span>
                </div>
                <p class="mb-0 text-muted" id="globalLoadingMessage">読み込み中...</p>
            </div>
        </div>
    </div>
</div>

<div aria-hidden="true" aria-labelledby="loginModalLabel" class="modal fade" id="loginModal" tabindex="-1">
    <div class="modal-dialog modal-dialog-centered">
        <div class="modal-content">
            <div class="modal-header">
                <h5 class="modal-title" id="loginModalLabel">
                    <i class="bi bi-box-arrow-in-right me-2"></i>ログイン
                </h5>
                <button aria-label="閉じる" class="btn-close" data-bs-dismiss="modal" type="button"></button>
            </div>
            <div class="modal-body">
                <div class="alert alert-danger d-none" id="loginErrorAlert"></div>
                <form action="/login" id="loginModalForm" method="post">
                    <input name="_csrf" value="${escapeHtml(opts.csrfToken)}" type="hidden">
                    <div class="form-floating mb-3">
                        <input autocomplete="username" class="form-control" id="modalUsername" name="username"
                               placeholder="ユーザー名" required type="text">
                        <label for="modalUsername">ユーザー名</label>
                    </div>
                    <div class="form-floating mb-3 position-relative">
                        <input autocomplete="current-password" class="form-control" id="modalPassword" name="password"
                               placeholder="パスワード" required type="password">
                        <label for="modalPassword">パスワード</label>
                        <button class="btn btn-link position-absolute end-0 top-50 translate-middle-y text-muted"
                                id="modalTogglePassword" style="z-index: 10;" type="button">
                            <i class="bi bi-eye" id="modalToggleIcon"></i>
                        </button>
                    </div>
                    <div class="d-grid">
                        <button class="btn btn-primary" id="loginSubmitBtn" type="submit">
                            <i class="bi bi-box-arrow-in-right me-1"></i>ログイン
                        </button>
                    </div>
                </form>
                <div class="text-center mt-3">
                    <hr class="my-3">
                    <small class="text-muted">または</small>
                </div>
                <div class="d-grid mt-2">
                    <button class="btn btn-outline-success" id="modalPasskeyLoginBtn" type="button">
                        <i class="bi bi-fingerprint me-1"></i>パスキーでログイン
                    </button>
                </div>
                <div class="mt-2 small text-muted text-center" id="modalPasskeyStatus"></div>
            </div>
        </div>
    </div>
</div>

<script>
    document.addEventListener('DOMContentLoaded', function () {
        const loginModal = document.getElementById('loginModal');
        if (!loginModal) return;

        const form = document.getElementById('loginModalForm');
        const usernameInput = document.getElementById('modalUsername');
        const passwordInput = document.getElementById('modalPassword');
        const toggleBtn = document.getElementById('modalTogglePassword');
        const toggleIcon = document.getElementById('modalToggleIcon');
        const errorAlert = document.getElementById('loginErrorAlert');
        const submitBtn = document.getElementById('loginSubmitBtn');
        const openBtn = document.getElementById('loginOpenBtn');
        const message = ${JSON.stringify(opts.loginMessage ?? null)};
        const errorMsg = ${JSON.stringify(opts.loginError ?? null)};
        const presetUsername = ${JSON.stringify(opts.loginUsername ?? null)};
        const shouldShowModal = ${JSON.stringify(Boolean(opts.showLoginModal))};
        const currentUserName = ${JSON.stringify(opts.user?.username ?? null)};
        window.currentUserName = currentUserName;

        if (presetUsername) usernameInput.value = presetUsername;
        if (errorMsg) {
            errorAlert.textContent = errorMsg;
            errorAlert.classList.remove('d-none');
        }
        if (shouldShowModal && window.bootstrap) {
            const modal = bootstrap.Modal.getOrCreateInstance(loginModal);
            modal.show();
            if (message) {
                errorAlert.classList.remove('d-none', 'alert-danger');
                errorAlert.classList.add('alert-success');
                errorAlert.textContent = message;
            }
        }

        if (openBtn) {
            openBtn.addEventListener('click', (e) => {
                e.preventDefault();
                bootstrap.Modal.getOrCreateInstance(loginModal).show();
            });
        }

        loginModal.addEventListener('shown.bs.modal', () => usernameInput.focus());
        loginModal.addEventListener('hidden.bs.modal', () => {
            form.reset();
            errorAlert.classList.add('d-none');
            errorAlert.textContent = '';
            passwordInput.type = 'password';
            toggleIcon.classList.remove('bi-eye-slash');
            toggleIcon.classList.add('bi-eye');
        });

        if (toggleBtn) {
            toggleBtn.addEventListener('click', (e) => {
                e.preventDefault();
                passwordInput.type = passwordInput.type === 'password' ? 'text' : 'password';
                toggleIcon.classList.toggle('bi-eye');
                toggleIcon.classList.toggle('bi-eye-slash');
            });
        }

        form.addEventListener('submit', async (e) => {
            e.preventDefault();
            const username = usernameInput.value.trim();
            const password = passwordInput.value.trim();
            if (!username || !password) {
                errorAlert.textContent = 'ユーザー名とパスワードを入力してください。';
                errorAlert.classList.remove('d-none');
                return;
            }

            submitBtn.disabled = true;
            submitBtn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>ログイン中...';
            errorAlert.classList.add('d-none');

            try {
                const formData = new FormData(form);
                const response = await fetch(form.action, {
                    method: 'POST',
                    body: formData,
                    credentials: 'same-origin',
                    headers: { 'X-Requested-With': 'XMLHttpRequest' },
                    redirect: 'follow'
                });

                if (response.ok) {
                    window.location.href = '/tools';
                } else {
                    const data = await response.json().catch(() => null);
                    errorAlert.textContent = (data && data.message) || 'ユーザー名またはパスワードが正しくありません。';
                    errorAlert.classList.remove('d-none', 'alert-success');
                    errorAlert.classList.add('alert-danger');
                }
            } catch {
                errorAlert.textContent = 'ネットワークエラーが発生しました。';
                errorAlert.classList.remove('d-none');
            } finally {
                submitBtn.disabled = false;
                submitBtn.innerHTML = '<i class="bi bi-box-arrow-in-right me-1"></i>ログイン';
            }
        });

        passwordInput.addEventListener('keypress', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                form.dispatchEvent(new Event('submit'));
            }
        });

        const passkeyLoginBtn = document.getElementById('modalPasskeyLoginBtn');
        const passkeyStatus = document.getElementById('modalPasskeyStatus');
        const b64uToArray = (b64) => Uint8Array.from(atob(b64.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
        const arrayToB64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=/g, "");

        async function handlePasskeyLogin() {
            const username = usernameInput.value.trim();
            try {
                if (passkeyLoginBtn) passkeyLoginBtn.disabled = true;
                if (passkeyStatus) {
                    passkeyStatus.textContent = 'チャレンジ取得中...';
                    passkeyStatus.classList.remove('text-danger');
                }
                const optionsUrl = username
                    ? '/api/webauthn/authentication/options?username=' + encodeURIComponent(username)
                    : '/api/webauthn/authentication/options';
                const res = await fetch(optionsUrl);
                if (!res.ok) {
                    const msg = (await res.json().catch(() => ({}))).message || 'パスキーが登録されていません';
                    throw new Error(msg);
                }
                const options = await res.json();
                const challengeId = options.challengeId;
                const publicKeyOptions = {
                    challenge: b64uToArray(options.challenge).buffer,
                    rpId: options.rpId,
                    timeout: options.timeout,
                    userVerification: options.userVerification
                };
                if (options.allowCredentials && options.allowCredentials.length > 0) {
                    publicKeyOptions.allowCredentials = options.allowCredentials.map(ac => ({
                        ...ac,
                        id: b64uToArray(ac.id).buffer
                    }));
                }
                if (passkeyStatus) passkeyStatus.textContent = '認証中...';
                const assertion = await navigator.credentials.get({ publicKey: publicKeyOptions });
                if (!assertion) throw new Error('認証がキャンセルされました');

                const finishUrl = challengeId
                    ? '/api/webauthn/authentication/finish/discoverable?challengeId=' + encodeURIComponent(challengeId)
                    : '/api/webauthn/authentication/finish?username=' + encodeURIComponent(username);
                const finishRes = await fetch(finishUrl, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        id: assertion.id,
                        rawId: arrayToB64u(assertion.rawId),
                        type: assertion.type,
                        response: {
                            authenticatorData: arrayToB64u(assertion.response.authenticatorData),
                            clientDataJSON: arrayToB64u(assertion.response.clientDataJSON),
                            signature: arrayToB64u(assertion.response.signature),
                            userHandle: assertion.response.userHandle ? arrayToB64u(assertion.response.userHandle) : null
                        }
                    })
                });
                if (!finishRes.ok) {
                    const msg = (await finishRes.json().catch(() => ({}))).message || '認証に失敗しました';
                    throw new Error(msg);
                }
                const result = await finishRes.json();
                if (passkeyStatus) passkeyStatus.textContent = 'ログイン成功' + (result.username ? ' (' + result.username + ')' : '') + '！リダイレクトします...';
                setTimeout(() => window.location.href = '/tools', 300);
            } catch (e) {
                if (passkeyStatus) {
                    const msgText = String(e?.message || '').toLowerCase();
                    const isCanceled = e?.name === 'NotAllowedError' || msgText.includes('cancel') || msgText.includes('not allowed') || msgText.includes('timed out');
                    passkeyStatus.textContent = isCanceled ? 'キャンセルされました' : 'エラー: ' + e.message;
                    passkeyStatus.classList.add('text-danger');
                }
            } finally {
                if (passkeyLoginBtn) passkeyLoginBtn.disabled = false;
            }
        }

        if (passkeyLoginBtn) passkeyLoginBtn.addEventListener('click', handlePasskeyLogin);
    });
</script>
</body>
</html>`;
}

function renderAdminSidebar(requestPath: string): string {
  return `<div>
    <div aria-labelledby="sidebarMenuLabel" class="offcanvas offcanvas-start offcanvas-md" id="sidebarMenu" tabindex="-1">
        <div class="offcanvas-body p-0">
            <ul class="nav flex-column">
                <li class="nav-item">
                    <a class="nav-link text-dark${requestPath === "/" ? " active" : ""}" href="/">
                        <i class="bi bi-house-door-fill"></i>
                        <span>Home</span>
                    </a>
                </li>
                <li class="nav-item">
                    <a class="nav-link text-dark${requestPath.startsWith("/manage/ip") ? " active" : ""}" href="/manage/ip">
                        <i class="bi bi-shield-lock"></i>
                        <span>IP管理</span>
                    </a>
                </li>
                <li class="nav-item">
                    <a class="nav-link text-dark${requestPath.startsWith("/manage/ua") ? " active" : ""}" href="/manage/ua">
                        <i class="bi bi-terminal"></i>
                        <span>User-Agent管理</span>
                    </a>
                </li>
            </ul>
        </div>
    </div>
</div>`;
}

function renderAdminHeader(title: string, csrfToken: string): string {
  return `<header class="header">
    <div class="d-flex align-items-center h-100 px-3 px-md-5 position-relative">
        <div>
            <button aria-controls="sidebarMenu" aria-label="メニューを開く" class="btn btn-primary d-md-none border-0"
                    data-bs-target="#sidebarMenu" data-bs-toggle="offcanvas" type="button">
                <i class="bi bi-list"></i>
            </button>
            <button aria-label="サイドバーを開閉" class="btn btn-primary d-none d-md-block border-0"
                    id="pcSidebarToggle" type="button">
                <i class="bi bi-list"></i>
            </button>
        </div>
        <div class="position-absolute top-50 start-50 translate-middle d-flex align-items-center">
            <strong>${escapeHtml(title)}</strong>
        </div>
        <div class="position-absolute top-50 end-0 translate-middle-y pe-3">
            <form action="/logout" class="m-0" method="post">
                <input name="_csrf" value="${escapeHtml(csrfToken)}" type="hidden">
                <button class="btn btn-outline-danger btn-sm" type="submit">
                    <i class="bi bi-box-arrow-right"></i>
                    <span class="d-none d-md-inline ms-1">ログアウト</span>
                </button>
            </form>
        </div>
    </div>
</header>`;
}

export function renderManageHubPage(csrfToken: string, assetVersion: string): string {
  return `<!DOCTYPE html>
<html lang="ja">
${renderCommonHead("管理画面", csrfToken, assetVersion)}
<body>
${renderAdminHeader("管理", csrfToken)}
${renderAdminSidebar("/manage")}
<main class="main-content p-4">
    <div class="container-fluid">
        <h2>管理画面</h2>
        <div class="alert alert-info">
            <p>メニュー管理・画面管理・パス管理は削除されました。</p>
            <p>以下の機能をご利用ください：</p>
            <ul>
                <li><a href="/manage/ip">IP管理</a></li>
                <li><a href="/manage/ua">User-Agent管理</a></li>
            </ul>
        </div>
    </div>
</main>
</body>
</html>`;
}

function formatDateTimeDisplay(iso: string): string {
  if (!iso) return "";
  return iso.replace("T", " ").slice(0, 19);
}

export function renderManageIpPage(opts: {
  csrfToken: string;
  assetVersion: string;
  whitelist: Array<{
    id: number;
    ipAddress: string;
    createdAt: string;
    blacklisted: boolean;
    blacklistedCount: number;
  }>;
  blacklist: Array<{
    id: number;
    ipAddress: string;
    createdAt: string;
    deleted: boolean;
    times: number;
  }>;
  latestPathsByIp: Record<string, string>;
  latestUserAgentsByIp: Record<string, string>;
}): string {
  const v = encodeURIComponent(opts.assetVersion);
  const optionsHtml = opts.whitelist
    .map(
      (w) =>
        `<option value="${escapeHtml(w.ipAddress)}" ${w.blacklisted ? "disabled" : ""}>${escapeHtml(
          w.ipAddress + (w.blacklisted ? "（登録済）" : "")
        )}</option>`
    )
    .join("");

  const whitelistRows = opts.whitelist
    .map(
      (ip) => `<tr data-ip="${escapeHtml(ip.ipAddress)}">
        <td>${ip.id}</td>
        <td>${escapeHtml(ip.ipAddress)}</td>
        <td class="text-truncate" style="max-width: 320px;">${escapeHtml(
          opts.latestPathsByIp[ip.ipAddress] || "-"
        )}</td>
        <td class="text-truncate" style="max-width: 360px;">${escapeHtml(
          opts.latestUserAgentsByIp[ip.ipAddress] || "-"
        )}</td>
        <td>${escapeHtml(formatDateTimeDisplay(ip.createdAt))}</td>
        <td><span>${ip.blacklisted ? "✔" : ""}</span></td>
        <td>${ip.blacklistedCount}</td>
    </tr>`
    )
    .join("");

  const blacklistRows = opts.blacklist
    .map(
      (ip) => `<tr data-ip="${escapeHtml(ip.ipAddress)}">
        <td>${ip.id}</td>
        <td>${escapeHtml(ip.ipAddress)}</td>
        <td class="text-truncate" style="max-width: 320px;">${escapeHtml(
          opts.latestPathsByIp[ip.ipAddress] || "-"
        )}</td>
        <td class="text-truncate" style="max-width: 360px;">${escapeHtml(
          opts.latestUserAgentsByIp[ip.ipAddress] || "-"
        )}</td>
        <td>${escapeHtml(formatDateTimeDisplay(ip.createdAt))}</td>
        <td>${ip.times}</td>
        <td><span>${ip.deleted ? "✔" : ""}</span></td>
        <td>
            <button class="btn btn-sm btn-outline-danger btn-blacklist-delete" data-id="${ip.id}" ${
        ip.deleted ? "disabled" : ""
      }>削除（論理）</button>
        </td>
    </tr>`
    )
    .join("");

  return `<!DOCTYPE html>
<html lang="ja">
${renderCommonHead("IP管理", opts.csrfToken, opts.assetVersion)}
<body>
${renderAdminHeader("IP管理", opts.csrfToken)}
${renderAdminSidebar("/manage/ip")}
<main class="main-content p-4">
    <div class="container-fluid">
        <h2 class="mb-3">IP管理</h2>
        <div class="mb-4">
            <div class="input-group" id="ipSearchBox">
                <span aria-hidden="true" class="input-group-text" id="ipSearchIcon"><i class="bi bi-search"></i></span>
                <input aria-label="IPアドレス検索" class="form-control" id="ipSearchInput" placeholder="IPアドレスを検索（部分一致）" type="text">
                <button aria-label="検索条件をクリア" class="btn btn-outline-secondary" id="ipSearchClear" type="button">クリア</button>
            </div>
            <div class="mt-2 d-flex gap-2 flex-wrap">
                <button class="btn btn-warning" id="btnAutoBlacklistUaMissing" type="button">UA欠損IPを一括ブラックリスト化</button>
                <small class="text-muted">アクセスログで User-Agent が空のIPを対象に、自動でブラックリスト登録します。</small>
            </div>
        </div>
        <div class="card mb-4">
            <div class="card-header">ブラックリスト登録</div>
            <div class="card-body d-flex gap-2 align-items-center flex-wrap">
                <select aria-label="ホワイトリストから選択" class="form-select" id="whitelistSelectForBlacklist" style="max-width: 360px;">
                    <option value="">ホワイトリストから選択...</option>
                    ${optionsHtml}
                </select>
                <button class="btn btn-outline-danger" id="btnAddToBlacklist">ブラックリストに登録</button>
                <small class="text-muted">※ 既にブラックリスト登録済みのIPは選択できません。</small>
            </div>
        </div>
        <h2>ホワイトリストIP一覧</h2>
        <div class="table-responsive">
            <table class="table table-bordered" id="whitelistTable">
                <thead>
                <tr><th>ID</th><th>IPアドレス</th><th>最新パス</th><th>最新UA</th><th>登録日時</th><th>BL</th><th>BL回数</th></tr>
                </thead>
                <tbody>${whitelistRows}</tbody>
            </table>
        </div>
        <h2>ブラックリストIP一覧</h2>
        <div class="table-responsive">
            <table class="table table-bordered" id="blacklistTable">
                <thead>
                <tr><th>ID</th><th>IPアドレス</th><th>最新パス</th><th>最新UA</th><th>登録日時</th><th>回数</th><th>削除フラグ</th><th>操作</th></tr>
                </thead>
                <tbody>${blacklistRows}</tbody>
            </table>
        </div>
    </div>
</main>
<script defer src="/js/ip-manage.js?v=${v}"></script>
</body>
</html>`;
}

export function renderManageUaPage(opts: {
  csrfToken: string;
  assetVersion: string;
  uaRules: Array<{ id: number; pattern: string; matchType: string }>;
}): string {
  const v = encodeURIComponent(opts.assetVersion);
  const rows = opts.uaRules
    .map(
      (r) => `<tr>
        <td>${r.id}</td>
        <td>${escapeHtml(r.pattern)}</td>
        <td>${escapeHtml(r.matchType)}</td>
        <td><button class="btn btn-sm btn-outline-danger btn-ua-delete" data-id="${r.id}">削除</button></td>
    </tr>`
    )
    .join("");

  return `<!DOCTYPE html>
<html lang="ja">
${renderCommonHead("User-Agent管理", opts.csrfToken, opts.assetVersion)}
<body>
${renderAdminHeader("User-Agent管理", opts.csrfToken)}
${renderAdminSidebar("/manage/ua")}
<main class="main-content p-4">
    <div class="container-fluid">
        <div class="card mb-4">
            <div class="card-header">ルールを追加</div>
            <div class="card-body d-flex gap-2 align-items-center flex-wrap">
                <input aria-label="User-Agentパターン" class="form-control" id="uaPattern" placeholder="User-Agent パターン（例: curl/）" maxlength="512" required style="max-width: 360px;"/>
                <select aria-label="マッチタイプ" class="form-select" id="uaMatchType" style="max-width: 200px;">
                    <option value="EXACT">EXACT（完全一致）</option>
                    <option value="PREFIX">PREFIX（前方一致）</option>
                    <option value="REGEX">REGEX（正規表現）</option>
                </select>
                <button class="btn btn-primary" id="btnAddUaRule">追加</button>
                <small class="text-muted">REGEXは大文字小文字を区別しません（IGNORE_CASE）。</small>
            </div>
            <div class="card-footer bg-light">
                <small class="text-info"><i class="bi bi-info-circle"></i> ルール追加時に、過去のアクセスログから該当するUser-AgentのIPアドレスも自動的にブロックされます。</small>
            </div>
        </div>
        <h2>ルール一覧</h2>
        <table class="table table-bordered" id="uaRulesTable">
            <thead><tr><th>ID</th><th>パターン</th><th>種別</th><th>操作</th></tr></thead>
            <tbody>${rows}</tbody>
        </table>
    </div>
</main>
<script defer src="/js/ua-manage.js?v=${v}"></script>
</body>
</html>`;
}
