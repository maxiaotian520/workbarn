!ifndef WORKBARN_INSTALLER_REMOVE_REGISTRY_NSH
!define WORKBARN_INSTALLER_REMOVE_REGISTRY_NSH

!macro WORKBARN_CLEAR_INSTALL_REGISTRY _REASON
  DeleteRegKey SHCTX "${UNINSTALL_REGISTRY_KEY}"
  DeleteRegKey SHCTX "${INSTALL_REGISTRY_KEY}"
  !insertmacro WORKBARN_LOG_EVENT "event=registry-clear reason=${_REASON} uninstallKey=${UNINSTALL_REGISTRY_KEY} installKey=${INSTALL_REGISTRY_KEY}"
!macroend

!macro WORKBARN_LOG_ATOMIC_REMOVE_FAILURE
  Push $9
  nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -Command "& { \
    $$ErrorActionPreference = 'SilentlyContinue'; \
    $$log = '$WorkbarnSessionLogPath'; \
    if (-not $$log) { $$log = Join-Path $$env:TEMP '${WORKBARN_FALLBACK_LOG}' }; \
    $$failed = '$WorkbarnAtomicFailedPath'; \
    $$instDir = '$INSTDIR'; \
    $$oldInstallDir = '$WorkbarnAtomicStagingDir'; \
    $$relative = $$failed; \
    if ($$failed.StartsWith($$instDir, [System.StringComparison]::CurrentCultureIgnoreCase)) { $$relative = $$failed.Substring($$instDir.Length).TrimStart('\') }; \
    $$tempCandidate = if ($$relative -and $$relative -ne $$failed) { Join-Path $$oldInstallDir $$relative } else { '' }; \
    $$kind = if ($$tempCandidate.Length -ge 260) { 'likely-long-path' } else { 'unknown' }; \
    $$payload = [ordered]@{ schemaVersion = 1; ts = (Get-Date -Format o); session = '$WorkbarnSessionId'; version = '${VERSION}'; arch = '${WORKBARN_TARGET_ARCH}'; updated = ('$WorkbarnIsUpdated' -eq '1'); instDir = '$INSTDIR'; event = 'remove-atomic-failed'; kind = $$kind; pathLength = $$failed.Length; tempCandidateLength = $$tempCandidate.Length; atomicFailedPath = $$failed; tempCandidate = $$tempCandidate }; \
    Add-Content -LiteralPath $$log -Encoding UTF8 -Value ($$payload | ConvertTo-Json -Compress -Depth 8) \
  }"`
  Pop $9
  Pop $9
!macroend

!macro WORKBARN_LOG_REMOVE_FAILURE_JSON _PHASE _FATAL _FAILED_PATH _EXTRA_FIELDS
  !insertmacro WORKBARN_LOG_JSON_EVENT "failure" "$$lockerText = '$WorkbarnLockerList'; $$processes = @(); if ($$lockerText -and $$lockerText -notlike 'Windows did not identify*' -and $$lockerText -ne 'unknown process') { $$processes = @($$lockerText -split ',\s*' | Where-Object { $$_ } | ForEach-Object { if ($$_ -match '^(.*)\(([0-9]+)\)$$') { [ordered]@{ name = $$Matches[1]; pid = [int]$$Matches[2] } } else { [ordered]@{ name = $$_; pid = $$null } } }) }; $$payload.code = '${WORKBARN_E_INSTALL_DIR_REMOVE_OR_LOCKED}'; $$payload.phase = '${_PHASE}'; $$payload.failedPath = '${_FAILED_PATH}'; $$payload.blockingProcesses = @($$processes); if ($$lockerText -like 'Workbarn installer(*)') { $$payload.fallbackReason = 'installer-self-lock'; $$payload.message = 'The installer process is using the install directory as its current output directory.' } elseif ($$processes.Count -eq 0) { $$payload.fallbackReason = 'restart-manager-no-process'; $$payload.message = 'Windows did not identify a specific locking process. Close terminals, editors, and file managers opened in the install folder.' } else { $$payload.fallbackReason = ''; $$payload.message = '' }; $$payload.fatal = ('${_FATAL}' -eq '1'); ${_EXTRA_FIELDS}"
!macroend

!macro WORKBARN_REMOVE_INSTALL_DIR
  StrCpy $WorkbarnRemoveResidueCount "0"
  ${If} $WorkbarnRemoveResidueRoot == ""
    StrCpy $WorkbarnRemoveResidueRoot "$INSTDIR"
  ${EndIf}
  StrCpy $WorkbarnRemoveFirstFailedPath ""
  nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -Command "& { \
    $$ErrorActionPreference = 'Continue'; \
    $$log = '$WorkbarnSessionLogPath'; \
    if (-not $$log) { $$log = Join-Path $$env:TEMP '${WORKBARN_FALLBACK_LOG}' }; \
    $$path = [System.IO.Path]::GetFullPath('$WorkbarnRemoveResidueRoot'); \
    $$firstFailedFile = '$PLUGINSDIR\workbarn-remove-first-failed.txt'; \
    Set-Content -LiteralPath $$firstFailedFile -Encoding UTF8 -NoNewline -Value ''; \
    function Write-InstallerLog($$message) { $$payload = [ordered]@{ schemaVersion = 1; ts = (Get-Date -Format o); session = '$WorkbarnSessionId'; version = '${VERSION}'; arch = '${WORKBARN_TARGET_ARCH}'; updated = ('$WorkbarnIsUpdated' -eq '1'); instDir = '$INSTDIR'; event = 'remove-log'; message = $$message }; if ($$message -match '(^|\s)event=([^\s]+)') { $$payload.event = $$Matches[2] }; Add-Content -LiteralPath $$log -Encoding UTF8 -Value ($$payload | ConvertTo-Json -Compress -Depth 8) } \
    function Convert-LongPath($$itemPath) { if ($$itemPath.StartsWith('\\')) { return '\\?\UNC\' + $$itemPath.TrimStart('\') } return '\\?\' + $$itemPath } \
    function Remove-WithRetries($$item, $$isDir) { \
      $$delays = @(200,500,1000); \
      for ($$i = 0; $$i -lt $$delays.Count; $$i++) { \
        try { \
          if ($$isDir) { [System.IO.Directory]::Delete((Convert-LongPath $$item), $$false) } else { [System.IO.File]::Delete((Convert-LongPath $$item)) } \
          return $$true \
        } catch { \
          if ($$i -lt $$delays.Count - 1) { Start-Sleep -Milliseconds $$delays[$$i] } else { Write-InstallerLog ('event=remove-resilient-leftover path=' + $$item + ' attempts=3 error=' + $$_.Exception.GetType().FullName + ': ' + $$_.Exception.Message); return $$false } \
        } \
      } \
      return $$false \
    } \
    try { \
      if (-not (Test-Path -LiteralPath $$path)) { Write-InstallerLog ('remove-longpath result=0 instDir=' + $$path); exit 0 } \
      $$failed = New-Object System.Collections.Generic.List[string]; \
      foreach ($$file in @(Get-ChildItem -LiteralPath $$path -Force -Recurse -File -ErrorAction SilentlyContinue | Sort-Object FullName -Descending)) { if (-not (Remove-WithRetries $$file.FullName $$false)) { $$failed.Add($$file.FullName) } } \
      foreach ($$dir in @(Get-ChildItem -LiteralPath $$path -Force -Recurse -Directory -ErrorAction SilentlyContinue | Sort-Object FullName -Descending)) { if (-not (Remove-WithRetries $$dir.FullName $$true)) { $$failed.Add($$dir.FullName) } } \
      if (-not (Remove-WithRetries $$path $$true)) { $$failed.Add($$path) } \
      Write-InstallerLog ('event=remove-resilient-summary failedCount=' + $$failed.Count + ' root=' + $$path); \
      if ($$failed.Count -gt 0) { Set-Content -LiteralPath $$firstFailedFile -Encoding UTF8 -NoNewline -Value $$failed[0]; exit $$failed.Count } \
      Write-InstallerLog ('remove-longpath result=0 instDir=' + $$path); \
      exit 0 \
    } catch { \
      Write-InstallerLog ('remove-longpath result=1 instDir=' + $$path + ' error=' + $$_.Exception.GetType().FullName + ': ' + $$_.Exception.Message); \
      exit 1 \
    } \
  }"`
  Pop $WorkbarnRemoveDirResult

  ClearErrors
  SetDetailsPrint none
  FileOpen $WorkbarnRemoveFirstFailedFile "$PLUGINSDIR\workbarn-remove-first-failed.txt" r
  ${IfNot} ${Errors}
    FileRead $WorkbarnRemoveFirstFailedFile $WorkbarnRemoveFirstFailedPath
    FileClose $WorkbarnRemoveFirstFailedFile
  ${EndIf}
  SetDetailsPrint lastused

  ${If} $WorkbarnRemoveDirResult == "error"
    !insertmacro WORKBARN_LOG_EVENT "event=remove-longpath fallback=RMDir reason=no-powershell root=$INSTDIR"
    RMDir /r "$WorkbarnRemoveResidueRoot"
    ${If} ${FileExists} "$WorkbarnRemoveResidueRoot\*.*"
      StrCpy $WorkbarnRemoveDirResult "1"
    ${Else}
      StrCpy $WorkbarnRemoveDirResult "0"
    ${EndIf}
  ${EndIf}

  ${If} $WorkbarnRemoveDirResult != 0
    StrCpy $WorkbarnRemoveResidueCount $WorkbarnRemoveDirResult
  ${EndIf}
!macroend

!macro customRemoveFiles
  !insertmacro WORKBARN_LOG_EVENT "remove-start instDir=$INSTDIR"
  Var /GLOBAL WorkbarnRemoveDirResult
  Var /GLOBAL WorkbarnAtomicFailedPath
  Var /GLOBAL WorkbarnAtomicRemoveSucceeded
  Var /GLOBAL WorkbarnAtomicStagingDir
  Var /GLOBAL WorkbarnRemoveResidueCount
  Var /GLOBAL WorkbarnRemoveResidueRoot
  Var /GLOBAL WorkbarnRemoveFirstFailedPath
  Var /GLOBAL WorkbarnRemoveFirstFailedFile
  StrCpy $WorkbarnAtomicFailedPath ""
  StrCpy $WorkbarnAtomicRemoveSucceeded "0"
  StrCpy $WorkbarnAtomicStagingDir ""
  StrCpy $WorkbarnRemoveResidueCount "0"
  StrCpy $WorkbarnRemoveResidueRoot "$INSTDIR"
  StrCpy $WorkbarnRemoveFirstFailedPath ""

  SetOutPath $TEMP
  StrCpy $WorkbarnCurrentOutDir "$TEMP"

  ${if} ${isUpdated}
    StrCpy $WorkbarnAtomicStagingDir "$INSTDIR.__old"
    ${If} ${FileExists} "$WorkbarnAtomicStagingDir\*.*"
      StrCpy $WorkbarnRemoveResidueRoot "$WorkbarnAtomicStagingDir"
      !insertmacro WORKBARN_LOG_EVENT "remove-stale-staging start root=$WorkbarnRemoveResidueRoot"
      !insertmacro WORKBARN_REMOVE_INSTALL_DIR
      StrCpy $WorkbarnRemoveResidueRoot "$INSTDIR"
    ${EndIf}

    workbarn_retry_atomic_rename:
      ClearErrors
      Rename "$INSTDIR" "$WorkbarnAtomicStagingDir"
    ${if} ${Errors}
      DetailPrint "Atomic update cleanup failed before replacing previous installation: $INSTDIR"
      StrCpy $WorkbarnAtomicFailedPath "$INSTDIR"
      !insertmacro WORKBARN_LOG_ATOMIC_REMOVE_FAILURE
      !insertmacro WORKBARN_CAPTURE_FAILED_PATH_LOCKERS "$WorkbarnAtomicFailedPath"
      ${IfNot} ${Silent}
        !insertmacro WORKBARN_PROMPT_FAILED_PATH_LOCKERS "$WorkbarnAtomicFailedPath" "atomic-failed" workbarn_retry_atomic_rename workbarn_cancel_atomic_rename workbarn_continue_atomic_failed
        workbarn_cancel_atomic_rename:
      ${EndIf}
      workbarn_continue_atomic_failed:
      !insertmacro WORKBARN_LOG_REMOVE_FAILURE_JSON "atomic-failed" "1" "$WorkbarnAtomicFailedPath" "$$payload.atomicFailedPath = '$WorkbarnAtomicFailedPath'"
      !insertmacro WORKBARN_LOG_EVENT "code=${WORKBARN_E_INSTALL_DIR_REMOVE_OR_LOCKED} phase=atomic-failed fatal=1 degraded=none firstFailed=$WorkbarnAtomicFailedPath atomicFailedPath=$WorkbarnAtomicFailedPath"
      !insertmacro WORKBARN_CLEAR_INSTALL_REGISTRY "remove-failed-before-quit"
      !insertmacro WORKBARN_FAIL_REPORTABLE_BILINGUAL ${WORKBARN_E_INSTALL_DIR_REMOVE_OR_LOCKED} "event=session-end result=fail code=${WORKBARN_E_INSTALL_DIR_REMOVE_OR_LOCKED} phase=atomic-failed fatal=1 firstFailed=$WorkbarnAtomicFailedPath lockers=$WorkbarnLockerList" "${WORKBARN_MSG_REPLACE_LOCKED_EN}" "${WORKBARN_MSG_REPLACE_LOCKED_ZH}" "${WORKBARN_MSG_CLOSE_SHOWN_FILE_ACTION_EN}" "${WORKBARN_MSG_CLOSE_SHOWN_FILE_ACTION_ZH}"
    ${else}
      !insertmacro WORKBARN_LOG_EVENT "remove-atomic result=0 staging=$WorkbarnAtomicStagingDir"
      StrCpy $WorkbarnAtomicRemoveSucceeded "1"
      StrCpy $WorkbarnRemoveResidueRoot "$WorkbarnAtomicStagingDir"
    ${endif}
  ${endif}

  workbarn_retry_remove_install_dir:
    !insertmacro WORKBARN_REMOVE_INSTALL_DIR
  ${if} $WorkbarnRemoveDirResult != 0
    !insertmacro WORKBARN_CAPTURE_FAILED_PATH_LOCKERS "$WorkbarnRemoveFirstFailedPath"
    ${if} $WorkbarnAtomicRemoveSucceeded == "1"
      ${IfNot} ${Silent}
        !insertmacro WORKBARN_PROMPT_FAILED_PATH_LOCKERS "$WorkbarnRemoveFirstFailedPath" "residual-delete-failed" workbarn_retry_remove_install_dir workbarn_cancel_remove_after_rm workbarn_continue_after_rm
        workbarn_cancel_remove_after_rm:
          !insertmacro WORKBARN_LOG_REMOVE_FAILURE_JSON "residual-delete-failed" "1" "$WorkbarnRemoveFirstFailedPath" "$$payload.residueRoot = '$WorkbarnRemoveResidueRoot'; $$payload.failedCount = '$WorkbarnRemoveResidueCount'; $$payload.removeDirResult = '$WorkbarnRemoveDirResult'; $$payload.atomicSucceeded = ('$WorkbarnAtomicRemoveSucceeded' -eq '1')"
          !insertmacro WORKBARN_LOG_EVENT "code=${WORKBARN_E_INSTALL_DIR_REMOVE_OR_LOCKED} phase=residual-delete-failed userAction=cancel fatal=1 residueRoot=$WorkbarnRemoveResidueRoot failedCount=$WorkbarnRemoveResidueCount firstFailed=$WorkbarnRemoveFirstFailedPath removeDirResult=$WorkbarnRemoveDirResult removeResidueCount=$WorkbarnRemoveResidueCount atomicFailedPath=$WorkbarnAtomicFailedPath atomicSucceeded=$WorkbarnAtomicRemoveSucceeded"
          !insertmacro WORKBARN_FAIL_REPORTABLE_BILINGUAL ${WORKBARN_E_INSTALL_DIR_REMOVE_OR_LOCKED} "event=session-end result=fail code=${WORKBARN_E_INSTALL_DIR_REMOVE_OR_LOCKED} phase=residual-delete-failed userAction=cancel fatal=1 firstFailed=$WorkbarnRemoveFirstFailedPath lockers=$WorkbarnLockerList" "${WORKBARN_MSG_PREVIOUS_FILE_OPEN_EN}" "${WORKBARN_MSG_PREVIOUS_FILE_OPEN_ZH}" "${WORKBARN_MSG_CLOSE_SHOWN_FILE_ACTION_EN}" "${WORKBARN_MSG_CLOSE_SHOWN_FILE_ACTION_ZH}"
      ${EndIf}
      workbarn_continue_after_rm:
      DetailPrint `Workbarn previous installation had locked residual files; continuing after atomic cleanup succeeded: $INSTDIR`
      !insertmacro WORKBARN_LOG_EVENT "code=${WORKBARN_E_INSTALL_DIR_REMOVE_OR_LOCKED} phase=residual-delete-failed degraded=continue fatal=0 residueRoot=$WorkbarnRemoveResidueRoot failedCount=$WorkbarnRemoveResidueCount firstFailed=$WorkbarnRemoveFirstFailedPath removeDirResult=$WorkbarnRemoveDirResult removeResidueCount=$WorkbarnRemoveResidueCount atomicFailedPath=$WorkbarnAtomicFailedPath atomicSucceeded=$WorkbarnAtomicRemoveSucceeded"
    ${else}
      DetailPrint `Can't safely remove previous installation without atomic cleanup proof: $INSTDIR`
      ${IfNot} ${Silent}
        !insertmacro WORKBARN_PROMPT_FAILED_PATH_LOCKERS "$WorkbarnRemoveFirstFailedPath" "residual-delete-failed-no-atomic-proof" workbarn_retry_remove_install_dir workbarn_cancel_remove_no_atomic workbarn_continue_remove_no_atomic
        workbarn_cancel_remove_no_atomic:
      ${EndIf}
      workbarn_continue_remove_no_atomic:
      !insertmacro WORKBARN_LOG_REMOVE_FAILURE_JSON "residual-delete-failed-no-atomic-proof" "1" "$WorkbarnRemoveFirstFailedPath" "$$payload.residueRoot = '$WorkbarnRemoveResidueRoot'; $$payload.failedCount = '$WorkbarnRemoveResidueCount'; $$payload.removeDirResult = '$WorkbarnRemoveDirResult'; $$payload.atomicSucceeded = ('$WorkbarnAtomicRemoveSucceeded' -eq '1')"
      !insertmacro WORKBARN_LOG_EVENT "code=${WORKBARN_E_INSTALL_DIR_REMOVE_OR_LOCKED} phase=residual-delete-failed-no-atomic-proof degraded=none fatal=1 residueRoot=$WorkbarnRemoveResidueRoot failedCount=$WorkbarnRemoveResidueCount firstFailed=$WorkbarnRemoveFirstFailedPath removeDirResult=$WorkbarnRemoveDirResult removeResidueCount=$WorkbarnRemoveResidueCount atomicFailedPath=$WorkbarnAtomicFailedPath atomicSucceeded=$WorkbarnAtomicRemoveSucceeded"
      !insertmacro WORKBARN_CLEAR_INSTALL_REGISTRY "remove-failed-before-quit"
      !insertmacro WORKBARN_FAIL_REPORTABLE_BILINGUAL ${WORKBARN_E_INSTALL_DIR_REMOVE_OR_LOCKED} "event=session-end result=fail code=${WORKBARN_E_INSTALL_DIR_REMOVE_OR_LOCKED} phase=residual-delete-failed-no-atomic-proof fatal=1 firstFailed=$WorkbarnRemoveFirstFailedPath removeDirResult=$WorkbarnRemoveDirResult lockers=$WorkbarnLockerList" "${WORKBARN_MSG_REMOVE_PREVIOUS_DIR_EN}" "${WORKBARN_MSG_REMOVE_PREVIOUS_DIR_ZH}" "${WORKBARN_MSG_CLOSE_INSTALL_DIR_ACTION_EN}" "${WORKBARN_MSG_CLOSE_INSTALL_DIR_ACTION_ZH}"
    ${endif}
  ${else}
    !insertmacro WORKBARN_LOG_EVENT "remove-final errors=0 instDir=$INSTDIR removeDirResult=$WorkbarnRemoveDirResult removeResidueCount=$WorkbarnRemoveResidueCount removeResidueRoot=$WorkbarnRemoveResidueRoot atomicFailedPath=$WorkbarnAtomicFailedPath atomicSucceeded=$WorkbarnAtomicRemoveSucceeded"
  ${endif}
!macroend

!macro customUnInit
  !insertmacro WORKBARN_LOG_EVENT "uninit instDir=$INSTDIR"
!macroend

!macro customUnInstall
  !insertmacro WORKBARN_LOG_EVENT "uninstall-section start instDir=$INSTDIR"
!macroend

!endif
