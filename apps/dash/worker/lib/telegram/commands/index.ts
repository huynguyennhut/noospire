// Telegram command / button / screen registry. Add a feature by creating a file here and listing its exports.
// Each command and action declares its RBAC `action`; the router (../router.ts) enforces it on every update.
import type { TgAction, TgCommand, TgScreen } from '../types';
import { help, link, start, unlink, unlinkConfirm } from './start';
import {
  langCmd, langSet, mainScreen, menuCmd, notifyCmd, notifyDigest, notifyQuiet, notifyThreshold, notifyToggle, orgCmd, orgScreen, orgSet,
  overviewScreen, settingsScreen, statusCmd, unlinkAsk,
} from './screens';
import { assetScreen, assetsCmd, assetsScreen } from './assets';
import {
  ackAction, ackCmd, ackScreen, assignAction, assignCmd, assignScreen, findingCmd, findingScreen, findingsCmd, findingsScreen, fpAction, fpAskAction, fpCmd,
} from './findings';
import {
  cancelAction, cancelCmd, cancelScreen, confirmScreen, profileScreen, recheckCmd, recheckScreen, runAction, runScreen, scanCmd, scanScreen, scansCmd, scansScreen,
} from './scan';
import { aiCmd, aiScreen, askAction, explainAction, explainCmd } from './ai';
import { reportCmd, reportScreen, reportSend } from './reports';
import { discoverCmd, discoverScreen, discoveryRun, scopeCmd, scopeConfirmScreen, scopeDecide, scopeScreen } from './scope';
import { monitorCmd, monitorConfirmScreen, monitorScreen, monitorSet } from './monitor';
import { newsCmd, newsItemScreen, newsScreen } from './news';
import {
  autoCmd, autoProfileScreen, autoScreen, autoSetAction, batchCancelAction, batchScreen, botKeyAskAction, bugReportAction, enginePickScreen, keyCmd,
  scanAllCmd, scanAllConfirmScreen, scanAllRunAction, scanAllScreen,
} from './auto';
import { enginesCmd, enginesScreen, infraAskAction, infraEnginesScreen, infraGuideScreen, infraScreen } from './engines';
import { tasksCmd, TASKS_COMMANDS, TASKS_ACTIONS, TASKS_SCREENS } from './tasks';
import { postureCmd, POSTURE_COMMANDS, POSTURE_ACTIONS, POSTURE_SCREENS } from './posture';
import { deepCmd, deepScreen, deepSet, proposalDecide, proposalsCmd, proposalsScreen } from './deep';
import { liveCmd } from '../status-card';
import { historyScreen, historyScreens } from './history';

export const COMMANDS: TgCommand[] = [start, help, link, unlink, orgCmd, statusCmd, notifyCmd, menuCmd, langCmd,
  assetsCmd, findingsCmd, findingCmd, fpCmd, ackCmd, assignCmd, scanCmd, scansCmd, cancelCmd, recheckCmd, reportCmd, monitorCmd,
  discoverCmd, scopeCmd, aiCmd, explainCmd, newsCmd, enginesCmd, autoCmd, scanAllCmd, keyCmd, liveCmd, deepCmd, proposalsCmd,
  tasksCmd, postureCmd, ...TASKS_COMMANDS, ...POSTURE_COMMANDS];
export const ACTIONS: TgAction[] = [unlinkConfirm, unlinkAsk, orgSet, langSet, notifyToggle, notifyThreshold, notifyDigest, notifyQuiet,
  ackAction, fpAskAction, fpAction, assignAction, runAction, cancelAction, askAction, explainAction, reportSend, scopeDecide, discoveryRun, monitorSet, infraAskAction,
  scanAllRunAction, batchCancelAction, autoSetAction, bugReportAction, botKeyAskAction, deepSet, proposalDecide,
  ...TASKS_ACTIONS, ...POSTURE_ACTIONS];
export const SCREENS: TgScreen[] = [mainScreen, overviewScreen, orgScreen, settingsScreen,
  assetsScreen, assetScreen, findingsScreen, findingScreen, ackScreen, assignScreen, scanScreen, profileScreen, confirmScreen, runScreen, scansScreen,
  cancelScreen, recheckScreen, aiScreen, reportScreen, scopeScreen, scopeConfirmScreen, discoverScreen, monitorScreen, monitorConfirmScreen,
  newsScreen, newsItemScreen, enginesScreen, infraScreen, infraEnginesScreen, infraGuideScreen,
  enginePickScreen, scanAllScreen, scanAllConfirmScreen, batchScreen, autoScreen, autoProfileScreen, deepScreen, proposalsScreen,
  historyScreen, ...TASKS_SCREENS, ...POSTURE_SCREENS];
