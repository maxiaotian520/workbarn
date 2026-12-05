!ifndef WORKBARN_INSTALLER_REPAIR_HEAL_NSH
!define WORKBARN_INSTALLER_REPAIR_HEAL_NSH

Var /GLOBAL WorkbarnRegistryInstallIsValid
Var /GLOBAL WorkbarnInnerFailureSummary
Var /GLOBAL WorkbarnInnerRootCode
Var /GLOBAL WorkbarnInnerFailureReadResult

!macro WORKBARN_READ_LAST_INNER_FAILURE
  InitPluginsDir
  StrCpy $WorkbarnInnerRootCode ""
  StrCpy $WorkbarnInnerFailureSummary "No specific locking process was identified. Close Workbarn, terminals, editors, and file managers opened in the install folder."
  nsExec::ExecToStack `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -Command "& { \
    $$ErrorActionPreference = 'SilentlyContinue'; \
    $$logPath = '$WorkbarnSessionLogPath'; \
    $$summary = 'No specific locking process was identified. Close Workbarn, terminals, editors, and file managers opened in the install folder.'; \
    $$code = ''; \
    if ($$logPath -and (Test-Path -LiteralPath $$logPath)) { \
      $$events = @(Get-Content -LiteralPath $$logPath -ErrorAction SilentlyContinue | ForEach-Object { try { $$_ | ConvertFrom-Json } catch { $$null } } | Where-Object { $$_ }); \
      $$failure = @($$events | Where-Object { $$_.event -eq 'failure' -and $$_.updated -eq $$true } | Select-Object -Last 1)[0]; \
      if (-not $$failure) { $$failure = @($$events | Where-Object { $$_.event -eq 'failure' } | Select-Object -Last 1)[0] }; \
      if ($$failure) { \
        $$code = ([string]$$failure.code).Trim(); \
        $$phase = ([string]$$failure.phase).Trim(); \
        $$path = ([string]$$failure.failedPath).Trim(); \
        $$blocking = ''; \
        $$processes = @($$failure.blockingProcesses); \
        if ($$processes.Count -gt 0) { $$blocking = (@($$processes | ForEach-Object { if ($$_.pid) { [string]$$_.name + '(' + [string]$$_.pid + ')' } else { [string]$$_.name } }) -join ', ') }; \
        if (-not $$blocking) { $$blocking = ([string]$$failure.message).Trim() }; \
        if (-not $$blocking) { $$blocking = 'Windows did not identify a specific locking process. Close terminals, editors, and file managers opened in the install folder.' }; \
        $$parts = @('- Outer installer: previous uninstaller exited with code $R0', ('- Inner failure: ' + $$code + ' phase ' + $$phase)); \
        if ($$path) { $$parts += ('- File or folder: ' + $$path) }; \
        $$parts += ('- Blocking process: ' + $$blocking); \
        $$summary = $$parts -join [Environment]::NewLine; \
      } \
    }; \
    if (-not $$code) { $$code = '-----' }; \
    [Console]::Out.Write($$code + '|' + $$summary) \
  }"`
  Pop $WorkbarnInnerFailureReadResult
  Pop $WorkbarnInnerFailureReadResult
  StrCpy $WorkbarnInnerRootCode $WorkbarnInnerFailureReadResult 5
  ${If} $WorkbarnInnerRootCode == "-----"
    StrCpy $WorkbarnInnerRootCode ""
  ${EndIf}
  StrCpy $WorkbarnInnerFailureSummary $WorkbarnInnerFailureReadResult 4096 6
!macroend

!macro WORKBARN_LOG_UNINSTALLER_REPAIR _PHASE
  nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -Command "& { \
    $$ErrorActionPreference = 'SilentlyContinue'; \
    $$log = '$WorkbarnSessionLogPath'; \
    if (-not $$log) { $$log = Join-Path $$env:TEMP '${WORKBARN_FALLBACK_LOG}' }; \
    $$path = '$INSTDIR\${UNINSTALL_FILENAME}'; \
    $$item = Get-Item -LiteralPath $$path -ErrorAction SilentlyContinue; \
    $$version = if ($$item) { $$item.VersionInfo.ProductVersion } else { '' }; \
    $$length = if ($$item) { $$item.Length } else { '' }; \
    $$payload = [ordered]@{ schemaVersion = 1; ts = (Get-Date -Format o); session = '$WorkbarnSessionId'; version = '${VERSION}'; arch = '${WORKBARN_TARGET_ARCH}'; updated = ('$WorkbarnIsUpdated' -eq '1'); instDir = '$INSTDIR'; event = 'uninstaller-repair'; phase = '${_PHASE}'; path = $$path; exists = [bool]$$item; productVersion = $$version; length = $$length }; \
    Add-Content -LiteralPath $$log -Encoding UTF8 -Value ($$payload | ConvertTo-Json -Compress -Depth 8) \
  }"`
  Pop $WorkbarnRepairLogResult
!macroend

!macro WORKBARN_REPAIR_INSTALLED_UNINSTALLER
  Var /GLOBAL WorkbarnInstalledUninstaller
  Var /GLOBAL WorkbarnBundledUninstaller
  Var /GLOBAL WorkbarnRepairLogResult

  !insertmacro WORKBARN_LOG_UNINSTALLER_REPAIR "before"
  StrCpy $WorkbarnInstalledUninstaller "$INSTDIR\${UNINSTALL_FILENAME}"

  InitPluginsDir
  StrCpy $WorkbarnBundledUninstaller "$PLUGINSDIR\Workbarn-fixed-uninstaller.exe"
  SetOverwrite on
  File "/oname=$PLUGINSDIR\Workbarn-fixed-uninstaller.exe" "${UNINSTALLER_OUT_FILE}"

  ${If} ${FileExists} "$WorkbarnInstalledUninstaller"
    ClearErrors
    CopyFiles /SILENT "$WorkbarnBundledUninstaller" "$WorkbarnInstalledUninstaller"
    ${If} ${Errors}
      !insertmacro WORKBARN_LOG_UNINSTALLER_REPAIR "copy-failed-retry"
      !insertmacro WORKBARN_STOP_APP_PROCESSES
      Sleep 1000

      ClearErrors
      CopyFiles /SILENT "$WorkbarnBundledUninstaller" "$WorkbarnInstalledUninstaller"
      ${If} ${Errors}
        ${If} ${FileExists} "$WorkbarnBundledUninstaller"
          !insertmacro WORKBARN_LOG_UNINSTALLER_REPAIR "copy-failed-using-bundled"
          !insertmacro WORKBARN_LOG_EVENT "event=uninstaller-repair phase=copy-failed-using-bundled"
        ${Else}
          !insertmacro WORKBARN_FAIL_REPORTABLE_BILINGUAL ${WORKBARN_E_UNINSTALLER_COPY_OR_REBUILD_FAILED} "uninstaller-repair copy-failed-retry-bundled-missing" "${WORKBARN_MSG_UNINSTALLER_COPY_LOCKED_EN}" "${WORKBARN_MSG_UNINSTALLER_COPY_LOCKED_ZH}" "${WORKBARN_MSG_UNINSTALLER_REPAIR_ACTION_EN}" "${WORKBARN_MSG_UNINSTALLER_REPAIR_ACTION_ZH}"
        ${EndIf}
      ${Else}
        !insertmacro WORKBARN_LOG_UNINSTALLER_REPAIR "after-copy-retry"
      ${EndIf}
    ${Else}
      !insertmacro WORKBARN_LOG_UNINSTALLER_REPAIR "after-copy"
    ${EndIf}
  ${Else}
    ClearErrors
    CopyFiles /SILENT "$WorkbarnBundledUninstaller" "$WorkbarnInstalledUninstaller"
    ${If} ${Errors}
      !insertmacro WORKBARN_FAIL_REPORTABLE_BILINGUAL ${WORKBARN_E_UNINSTALLER_COPY_OR_REBUILD_FAILED} "uninstaller-repair rebuild-failed" "${WORKBARN_MSG_UNINSTALLER_REBUILD_FAILED_EN}" "${WORKBARN_MSG_UNINSTALLER_REBUILD_FAILED_ZH}" "${WORKBARN_MSG_UNINSTALLER_REPAIR_ACTION_EN}" "${WORKBARN_MSG_UNINSTALLER_REPAIR_ACTION_ZH}"
    ${EndIf}

    ${IfNot} ${FileExists} "$WorkbarnInstalledUninstaller"
      !insertmacro WORKBARN_FAIL_REPORTABLE_BILINGUAL ${WORKBARN_E_UNINSTALLER_COPY_OR_REBUILD_FAILED} "uninstaller-repair rebuild-missing-after-copy" "${WORKBARN_MSG_UNINSTALLER_REBUILD_MISSING_EN}" "${WORKBARN_MSG_UNINSTALLER_REBUILD_MISSING_ZH}" "${WORKBARN_MSG_UNINSTALLER_REPAIR_ACTION_EN}" "${WORKBARN_MSG_UNINSTALLER_REPAIR_ACTION_ZH}"
    ${EndIf}

    !insertmacro WORKBARN_LOG_UNINSTALLER_REPAIR "rebuilt"
    !insertmacro WORKBARN_LOG_EVENT "event=uninstaller-repair phase=rebuilt"
  ${EndIf}
!macroend

!macro WORKBARN_HEAL_INSTALL_REGISTRY
  Var /GLOBAL WorkbarnRegInstallLocation
  Var /GLOBAL WorkbarnRegUninstallString
  Var /GLOBAL WorkbarnRegInstallExe

  StrCpy $WorkbarnRegistryInstallIsValid "0"

  ReadRegStr $WorkbarnRegInstallLocation SHCTX "${INSTALL_REGISTRY_KEY}" "InstallLocation"
  ReadRegStr $WorkbarnRegUninstallString SHCTX "${UNINSTALL_REGISTRY_KEY}" "UninstallString"

  ${If} $WorkbarnRegInstallLocation == ""
    !insertmacro WORKBARN_LOG_EVENT "event=registry-heal phase=missing-install-location uninstallString=$WorkbarnRegUninstallString"
    !insertmacro WORKBARN_CLEAR_INSTALL_REGISTRY "missing-install-location"
  ${Else}
    StrCpy $WorkbarnRegInstallExe "$WorkbarnRegInstallLocation\${WORKBARN_APP_EXECUTABLE_FILENAME}"
    ${If} ${FileExists} "$WorkbarnRegInstallExe"
      StrCpy $INSTDIR "$WorkbarnRegInstallLocation"
      StrCpy $WorkbarnRegistryInstallIsValid "1"
      !insertmacro WORKBARN_LOG_EVENT "event=registry-heal phase=valid-install-location instDir=$INSTDIR uninstallString=$WorkbarnRegUninstallString"
    ${Else}
      !insertmacro WORKBARN_LOG_EVENT "event=registry-heal phase=stale-install-location installLocation=$WorkbarnRegInstallLocation uninstallString=$WorkbarnRegUninstallString"
      !insertmacro WORKBARN_CLEAR_INSTALL_REGISTRY "stale-install-location"
    ${EndIf}
  ${EndIf}
!macroend

!macro WORKBARN_LOG_UNINSTALL_RESULT _ROOT_KEY _HAD_ERRORS
  nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -Command "& { \
    $$ErrorActionPreference = 'SilentlyContinue'; \
    $$log = '$WorkbarnSessionLogPath'; \
    if (-not $$log) { $$log = Join-Path $$env:TEMP '${WORKBARN_FALLBACK_LOG}' }; \
    $$payload = [ordered]@{ schemaVersion = 1; ts = (Get-Date -Format o); session = '$WorkbarnSessionId'; version = '${VERSION}'; arch = '${WORKBARN_TARGET_ARCH}'; updated = ('$WorkbarnIsUpdated' -eq '1'); instDir = '$INSTDIR'; event = 'uninstall-result'; root = '${_ROOT_KEY}'; launchErrors = '${_HAD_ERRORS}'; exitCode = '$R0' }; \
    Add-Content -LiteralPath $$log -Encoding UTF8 -Value ($$payload | ConvertTo-Json -Compress -Depth 8) \
  }"`
  Pop $WorkbarnUninstallLogResult
!macroend

!macro WORKBARN_HANDLE_UNINSTALL_RESULT _ROOT_KEY _LABEL_PREFIX
  ${If} ${Errors}
    StrCpy $WorkbarnUninstallHadErrors "1"
  ${Else}
    StrCpy $WorkbarnUninstallHadErrors "0"
  ${EndIf}

  !insertmacro WORKBARN_LOG_UNINSTALL_RESULT "${_ROOT_KEY}" "$WorkbarnUninstallHadErrors"

  ${If} $WorkbarnUninstallHadErrors == "1"
    DetailPrint `Uninstall was not successful. Not able to launch uninstaller!`
    Return
  ${EndIf}

  ${If} $R0 != 0
      DetailPrint `Uninstall was not successful. Uninstaller error code: $R0.`
      !insertmacro WORKBARN_READ_LAST_INNER_FAILURE
      ${If} $WorkbarnLockerList != ""
        StrCpy $WorkbarnInnerFailureSummary "- Failure: previous uninstaller failed with exit code $R0$\r$\n- File or folder: $INSTDIR$\r$\n- Blocking process: $WorkbarnLockerList"
      ${EndIf}
      !insertmacro WORKBARN_LOG_EVENT "event=old-uninstaller-failed action=report exitCode=$R0 lockers=$WorkbarnLockerList uninstallerDetail=$WorkbarnInnerFailureSummary"
      ${If} $WorkbarnInnerRootCode != ""
        !insertmacro WORKBARN_FAIL_REPORTABLE_ROOTED_BILINGUAL_DIAGNOSTICS "$WorkbarnInnerRootCode" ${WORKBARN_E_OLD_UNINSTALL_FAILED} "old-uninstaller exitCode=$R0 lockers=$WorkbarnLockerList uninstallerDetail=$WorkbarnInnerFailureSummary" "${WORKBARN_MSG_OLD_UNINSTALL_FAILED_EN}" "${WORKBARN_MSG_OLD_UNINSTALL_FAILED_ZH}" "${WORKBARN_MSG_OLD_UNINSTALL_ACTION_EN}" "${WORKBARN_MSG_OLD_UNINSTALL_ACTION_ZH}" "$WorkbarnInnerFailureSummary" "$WorkbarnInnerFailureSummary"
      ${Else}
        !insertmacro WORKBARN_FAIL_REPORTABLE_BILINGUAL_DIAGNOSTICS ${WORKBARN_E_OLD_UNINSTALL_FAILED} "old-uninstaller exitCode=$R0 lockers=$WorkbarnLockerList uninstallerDetail=$WorkbarnInnerFailureSummary" "${WORKBARN_MSG_OLD_UNINSTALL_FAILED_EN}" "${WORKBARN_MSG_OLD_UNINSTALL_FAILED_ZH}" "${WORKBARN_MSG_OLD_UNINSTALL_ACTION_EN}" "${WORKBARN_MSG_OLD_UNINSTALL_ACTION_ZH}" "$WorkbarnInnerFailureSummary" "$WorkbarnInnerFailureSummary"
      ${EndIf}
  ${EndIf}
!macroend

!macro customInit
  !insertmacro WORKBARN_HEAL_INSTALL_REGISTRY
  ${If} $WorkbarnRegistryInstallIsValid == "1"
    !insertmacro WORKBARN_REPAIR_INSTALLED_UNINSTALLER
  ${EndIf}
!macroend

!macro customUnInstallCheck
  !insertmacro WORKBARN_HANDLE_UNINSTALL_RESULT "SHELL_CONTEXT" "shctx"
!macroend

!macro customUnInstallCheckCurrentUser
  !insertmacro WORKBARN_HANDLE_UNINSTALL_RESULT "HKEY_CURRENT_USER" "hkcu"
!macroend

!endif
