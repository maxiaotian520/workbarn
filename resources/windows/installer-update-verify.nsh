!ifndef WORKBARN_INSTALLER_UPDATE_VERIFY_NSH
!define WORKBARN_INSTALLER_UPDATE_VERIFY_NSH

Var /GLOBAL WorkbarnUninstallHadErrors
Var /GLOBAL WorkbarnUninstallLogResult
Var /GLOBAL WorkbarnVerifyResourceResult
Var /GLOBAL WorkbarnUpdatedAppExitWaitResult
Var /GLOBAL WorkbarnActiveMarkerExecResult
Var /GLOBAL WorkbarnActiveMarkerResult

!define WORKBARN_ACTIVE_INSTALLER_MARKER "workbarn-installer-active.marker"

!macro WORKBARN_BRING_UPDATED_INSTALLER_TO_FRONT
  ${If} ${isUpdated}
    BringToFront
    !insertmacro WORKBARN_SLOG "event=updated-installer-foreground action=bring-to-front"
  ${EndIf}
!macroend

!macro WORKBARN_WAIT_FOR_UPDATED_APP_EXIT
  ${If} ${isUpdated}
    !insertmacro WORKBARN_SLOG "event=updated-app-exit-wait phase=start"
    StrCpy $WorkbarnUpdatedAppExitWaitResult "0"

    nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -Command "& { \
      $$ErrorActionPreference = 'SilentlyContinue'; \
      $$deadline = (Get-Date).AddSeconds(10); \
      $$target = [System.IO.Path]::GetFullPath((Join-Path '$INSTDIR' '${WORKBARN_APP_EXECUTABLE_FILENAME}')); \
      do { \
        $$hits = @(Get-CimInstance -ClassName Win32_Process | Where-Object { \
          $$path = $$_.ExecutablePath; \
          if (-not $$path) { $$path = $$_.Path } \
          $$_.Name -ieq '${WORKBARN_APP_EXECUTABLE_FILENAME}' -and $$path -and \
          [string]::Equals([System.IO.Path]::GetFullPath($$path), $$target, [System.StringComparison]::CurrentCultureIgnoreCase) \
        }); \
        if ($$hits.Count -eq 0) { exit 0 }; \
        Start-Sleep -Milliseconds 500; \
      } while ((Get-Date) -lt $$deadline); \
      exit 1 \
    }"`
    Pop $WorkbarnUpdatedAppExitWaitResult

    ${If} $WorkbarnUpdatedAppExitWaitResult != 0
      !insertmacro WORKBARN_SLOG "event=updated-app-exit-wait phase=timeout action=stop"
      !insertmacro WORKBARN_STOP_APP_PROCESSES
    ${EndIf}

    !insertmacro WORKBARN_SLOG "event=updated-app-exit-wait phase=done result=$WorkbarnUpdatedAppExitWaitResult"
  ${EndIf}
!macroend

!macro WORKBARN_RECORD_ACTIVE_INSTALLER_MARKER
  nsExec::ExecToStack `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -Command "& { \
    $$ErrorActionPreference = 'SilentlyContinue'; \
    $$marker = Join-Path $$env:TEMP '${WORKBARN_ACTIVE_INSTALLER_MARKER}'; \
    if (-not (Test-Path -LiteralPath $$marker)) { Write-Output 'missing'; exit 0 }; \
    $$item = Get-Item -LiteralPath $$marker; \
    if ($$item.LastWriteTime -lt (Get-Date).AddHours(-2)) { Write-Output 'stale'; exit 0 }; \
    Write-Output 'active' \
  }"`
  Pop $WorkbarnActiveMarkerExecResult
  Pop $WorkbarnActiveMarkerResult
  ${If} $WorkbarnActiveMarkerResult == "active"
    !insertmacro WORKBARN_SLOG "event=installer-active-marker state=active"
  ${ElseIf} $WorkbarnActiveMarkerResult == "stale"
    !insertmacro WORKBARN_SLOG "event=installer-active-marker state=stale"
  ${Else}
    !insertmacro WORKBARN_SLOG "event=installer-active-marker state=missing"
  ${EndIf}
!macroend

!macro WORKBARN_WRITE_ACTIVE_INSTALLER_MARKER
  nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -Command "& { \
    $$ErrorActionPreference = 'SilentlyContinue'; \
    $$marker = Join-Path $$env:TEMP '${WORKBARN_ACTIVE_INSTALLER_MARKER}'; \
    Set-Content -LiteralPath $$marker -Encoding UTF8 -Value ('pid=' + $$PID + ';session=$WorkbarnSessionId;started=' + (Get-Date -Format o)) \
  }"`
  Pop $WorkbarnActiveMarkerResult
!macroend

!macro WORKBARN_CLEAR_ACTIVE_INSTALLER_MARKER
  !ifndef BUILD_UNINSTALLER
    nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -Command "& { \
      $$ErrorActionPreference = 'SilentlyContinue'; \
      Remove-Item -LiteralPath (Join-Path $$env:TEMP '${WORKBARN_ACTIVE_INSTALLER_MARKER}') -Force \
    }"`
    Pop $WorkbarnActiveMarkerResult
  !endif
!macroend

!macro WORKBARN_OVERRIDE_SINGLE_INSTANCE
!macroend

!macro WORKBARN_OVERRIDE_APP_CANNOT_BE_CLOSED_MESSAGE
  !pragma warning disable 6030
  LangString appCannotBeClosed 1033 "${WORKBARN_MSG_APP_CANNOT_BE_CLOSED_ZH}$\r$\n$\r$\n${WORKBARN_MSG_BLOCK_SEPARATOR}$\r$\n$\r$\n${WORKBARN_MSG_APP_CANNOT_BE_CLOSED_EN}"
  LangString appCannotBeClosed 2052 "${WORKBARN_MSG_APP_CANNOT_BE_CLOSED_ZH}$\r$\n$\r$\n${WORKBARN_MSG_BLOCK_SEPARATOR}$\r$\n$\r$\n${WORKBARN_MSG_APP_CANNOT_BE_CLOSED_EN}"
  !pragma warning default 6030
!macroend

!macro WORKBARN_INSTALLER_CUSTOM_HEADER
  !insertmacro WORKBARN_OVERRIDE_SINGLE_INSTANCE
  !insertmacro WORKBARN_OVERRIDE_APP_CANNOT_BE_CLOSED_MESSAGE
!macroend

!macro WORKBARN_RELEASE_INSTALL_DIR_OUTDIR
  InitPluginsDir
  SetOutPath "$PLUGINSDIR"
  StrCpy $WorkbarnCurrentOutDir "$PLUGINSDIR"
!macroend

; Resolve the machine's real native architecture (arm64 / x64 / x86) for diagnostics.
; Backed by IsWow64Process2 (via x64.nsh), so it reports the true hardware arch even when
; the installer runs under x86/x64 emulation. Replaces the old hardcoded "non-arm64" detail.
!macro WORKBARN_DETECT_NATIVE_ARCH _OUT
  ${If} ${IsNativeARM64}
    StrCpy ${_OUT} "arm64"
  ${ElseIf} ${RunningX64}
    StrCpy ${_OUT} "x64"
  ${Else}
    StrCpy ${_OUT} "x86"
  ${EndIf}
!macroend

!macro WORKBARN_INSTALLER_PREINIT
  !ifdef BUILD_UNINSTALLER
    StrCpy $WorkbarnSessionId ""
    StrCpy $WorkbarnIsUpdated "0"
    StrCpy $WorkbarnSessionLogResult ""
    StrCpy $WorkbarnSessionLogPath "$TEMP\${WORKBARN_FALLBACK_LOG}"
    StrCpy $WorkbarnUninstallHadErrors "0"
    StrCpy $WorkbarnUninstallLogResult ""
    StrCpy $WorkbarnVerifyResourceResult ""
    StrCpy $WorkbarnUpdatedAppExitWaitResult ""
    StrCpy $WorkbarnActiveMarkerExecResult ""
    StrCpy $WorkbarnActiveMarkerResult ""
    StrCpy $WorkbarnStopResult ""
    StrCpy $WorkbarnLockerListZh ""
    StrCpy $WorkbarnLockerListEn ""
  !else
    !insertmacro WORKBARN_RELEASE_INSTALL_DIR_OUTDIR
    !insertmacro WORKBARN_SESSION_BEGIN
    !insertmacro WORKBARN_SLOG "event=installer-outdir-release outDir=$WorkbarnCurrentOutDir instDir=$INSTDIR"
    ; Guard target/machine architecture as early as possible: this runs before customInit's
    ; registry heal/clear/repair, so a wrong-arch installer aborts without mutating an existing
    ; correct-arch install's registry or uninstaller state. (Sentry ELECTRON-3BX / code E1040)
    !insertmacro WORKBARN_ASSERT_TARGET_ARCH
    !insertmacro WORKBARN_BRING_UPDATED_INSTALLER_TO_FRONT
    !insertmacro WORKBARN_RECORD_ACTIVE_INSTALLER_MARKER
    !insertmacro WORKBARN_WRITE_ACTIVE_INSTALLER_MARKER
  !endif
!macroend

!macro WORKBARN_VERIFY_REQUIRED_FILE _PATH _LABEL
  ${IfNot} ${FileExists} "${_PATH}"
    !insertmacro WORKBARN_LOG_EVENT "verify-required-file missing label=${_LABEL} path=${_PATH}"
    !insertmacro WORKBARN_FAIL_UX \
      "${WORKBARN_E_CORE_APP_FILES_INCOMPLETE}" \
      "verify-required-file missing label=${_LABEL} path=${_PATH}" \
      "${WORKBARN_MSG_VERIFY_REQUIRED_FILE_ZH} ${_LABEL}" \
      "${WORKBARN_MSG_VERIFY_REQUIRED_FILE_EN} ${_LABEL}" \
      "${WORKBARN_MSG_VERIFY_REQUIRED_FILE_ACTION_ZH}" \
      "${WORKBARN_MSG_VERIFY_REQUIRED_FILE_ACTION_EN}" \
      "verify-required-file missing label=${_LABEL} path=${_PATH}" \
      "verify-required-file missing label=${_LABEL} path=${_PATH}"
  ${Else}
    !insertmacro WORKBARN_LOG_EVENT "verify-required-file ok label=${_LABEL} path=${_PATH}"
  ${EndIf}
!macroend

!macro WORKBARN_VERIFY_CORE_APP_FILES
  !insertmacro WORKBARN_LOG_EVENT "verify-install start instDir=$INSTDIR"
  !insertmacro WORKBARN_VERIFY_REQUIRED_FILE "$INSTDIR\Workbarn.exe" "Workbarn.exe"
  !insertmacro WORKBARN_VERIFY_REQUIRED_FILE "$INSTDIR\ffmpeg.dll" "ffmpeg.dll"
  !insertmacro WORKBARN_VERIFY_REQUIRED_FILE "$INSTDIR\libEGL.dll" "libEGL.dll"
  !insertmacro WORKBARN_VERIFY_REQUIRED_FILE "$INSTDIR\libGLESv2.dll" "libGLESv2.dll"
  !insertmacro WORKBARN_VERIFY_REQUIRED_FILE "$INSTDIR\d3dcompiler_47.dll" "d3dcompiler_47.dll"
  !insertmacro WORKBARN_VERIFY_REQUIRED_FILE "$INSTDIR\dxcompiler.dll" "dxcompiler.dll"
  !insertmacro WORKBARN_VERIFY_REQUIRED_FILE "$INSTDIR\dxil.dll" "dxil.dll"
  !insertmacro WORKBARN_VERIFY_REQUIRED_FILE "$INSTDIR\vk_swiftshader.dll" "vk_swiftshader.dll"
  !insertmacro WORKBARN_VERIFY_REQUIRED_FILE "$INSTDIR\vulkan-1.dll" "vulkan-1.dll"
  !insertmacro WORKBARN_VERIFY_REQUIRED_FILE "$INSTDIR\resources\app.asar" "resources\app.asar"
!macroend

!macro WORKBARN_VERIFY_BUNDLED_WORKBARNCORE_RESOURCES _RUNTIME_KEY
  InitPluginsDir
  File "/oname=$PLUGINSDIR\verify-bundled-workbarncore-install.ps1" "${PROJECT_DIR}\resources\windows\support\verify-bundled-workbarncore-install.ps1"
  nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "$PLUGINSDIR\verify-bundled-workbarncore-install.ps1" -InstallDir "$INSTDIR" -RuntimeKey "${_RUNTIME_KEY}" -LogPath "$WorkbarnSessionLogPath"`
  Pop $WorkbarnVerifyResourceResult

  ${If} $WorkbarnVerifyResourceResult != 0
    !insertmacro WORKBARN_FAIL_UX \
      "${WORKBARN_E_BUNDLED_WORKBARNCORE_INCOMPLETE}" \
      "event=session-end result=fail code=${WORKBARN_E_BUNDLED_WORKBARNCORE_INCOMPLETE} detail=bundled-workbarncore-incomplete runtime=${_RUNTIME_KEY} result=$WorkbarnVerifyResourceResult" \
      "${WORKBARN_MSG_BUNDLED_WORKBARNCORE_INCOMPLETE_ZH}" \
      "${WORKBARN_MSG_BUNDLED_WORKBARNCORE_INCOMPLETE_EN}" \
      "${WORKBARN_MSG_BUNDLED_WORKBARNCORE_INCOMPLETE_ACTION_ZH}" \
      "${WORKBARN_MSG_BUNDLED_WORKBARNCORE_INCOMPLETE_ACTION_EN}" \
      "bundled-workbarncore-incomplete runtime=${_RUNTIME_KEY} result=$WorkbarnVerifyResourceResult instDir=$INSTDIR" \
      "bundled-workbarncore-incomplete runtime=${_RUNTIME_KEY} result=$WorkbarnVerifyResourceResult instDir=$INSTDIR"
  ${EndIf}
!macroend

!macro customInstall
  !insertmacro WORKBARN_VERIFY_CORE_APP_FILES
  !insertmacro WORKBARN_VERIFY_BUNDLED_WORKBARNCORE_RESOURCES "${WORKBARN_RUNTIME_KEY}"
  !insertmacro WORKBARN_LOG_EVENT "verify-install ok instDir=$INSTDIR"
  !insertmacro WORKBARN_CLEAR_ACTIVE_INSTALLER_MARKER
  !insertmacro WORKBARN_SESSION_SUCCESS
!macroend

!endif
