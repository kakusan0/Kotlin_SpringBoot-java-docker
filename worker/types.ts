export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  APP_ASSET_VERSION?: string;
  APP_ENCRYPTION_KEY?: string;
  WEBAUTHN_RP_ID?: string;
  WEBAUTHN_RP_NAME?: string;
  WEBAUTHN_RP_ORIGIN?: string;
  ENFORCE_GEOIP?: string;
}

export interface AuthUser {
  username: string;
  roles: string[];
  sessionId: string;
}

export interface AppVariables {
  user: AuthUser | null;
  csrfToken: string;
  requestId: string;
  remoteIp: string;
}

export interface AppContext {
  Bindings: Env;
  Variables: AppVariables;
}

export interface TimesheetEntryDto {
  id?: number;
  workDate: string;
  userName: string;
  startTime?: string;
  endTime?: string;
  note?: string;
  createdAt?: string;
  updatedAt?: string;
  breakMinutes?: number;
  durationMinutes?: number;
  workingMinutes?: number;
  version: number;
  holidayWork: boolean;
  workLocation?: string;
  irregularWorkType?: string;
  irregularWorkDesc?: string;
  irregularWorkData?: string;
  lateTime?: string;
  lateDesc?: string;
  earlyTime?: string;
  earlyDesc?: string;
  freeNote?: string;
  paidLeave?: string;
}

export interface UserSettingsDto {
  id?: number;
  userName: string;
  companyAffiliation?: string;
  section?: number;
  branchOffice?: string;
  workGroup?: number;
  employeeNumber?: string;
  siteRegularHours?: string;
  displayName?: string;
  createdAt?: string;
  updatedAt?: string;
}
