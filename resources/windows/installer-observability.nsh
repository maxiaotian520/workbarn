!ifndef WORKBARN_INSTALLER_OBSERVABILITY_NSH
!define WORKBARN_INSTALLER_OBSERVABILITY_NSH

!define WORKBARN_APP_EXECUTABLE_FILENAME "Workbarn.exe"
!define WORKBARN_FALLBACK_LOG "workbarn-installer-${VERSION}-fallback-log.jsonl"

!pragma warning disable 6001
Var /GLOBAL WorkbarnSessionId
Var /GLOBAL WorkbarnIsUpdated
Var /GLOBAL WorkbarnSessionLogResult
Var /GLOBAL WorkbarnSessionLogPath

!macro WORKBARN_SESSION_HEADER
  !insertmacro WORKBARN_SLOG "event=header arch=${WORKBARN_TARGET_ARCH} updated=$WorkbarnIsUpdated instDir=$INSTDIR version=${VERSION} log=$WorkbarnSessionLogPath detail=customHeader"
!macroend

!macro WORKBARN_SLOG _MESSAGE
  Push $9
  nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -Command "& { \
    $$ErrorActionPreference = 'SilentlyContinue'; \
    $$log = '$WorkbarnSessionLogPath'; \
    if (-not $$log) { $$log = Join-Path $$env:TEMP '${WORKBARN_FALLBACK_LOG}' }; \
    $$session = '$WorkbarnSessionId'; \
    if (-not $$session) { $$session = 'uninitialized' }; \
    $$message = '${_MESSAGE}'; \
    $$event = 'log'; \
    if ($$message -match '(^|\s)event=([^\s]+)') { $$event = $$Matches[2] } else { $$first = @($$message -split '\s+', 2)[0]; if ($$first -and $$first -notmatch '=') { $$event = $$first } }; \
    $$payload = [ordered]@{ schemaVersion = 1; ts = (Get-Date -Format o); session = $$session; version = '${VERSION}'; arch = '${WORKBARN_TARGET_ARCH}'; updated = ('$WorkbarnIsUpdated' -eq '1'); instDir = '$INSTDIR'; event = $$event; message = $$message }; \
    $$json = $$payload | ConvertTo-Json -Compress -Depth 8; \
    Add-Content -LiteralPath $$log -Encoding UTF8 -Value $$json \
  }"`
  Pop $9
  Pop $9
!macroend

!macro WORKBARN_LOG_EVENT _MESSAGE
  Push $9
  nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -Command "& { \
    $$ErrorActionPreference = 'SilentlyContinue'; \
    $$log = '$WorkbarnSessionLogPath'; \
    if (-not $$log) { $$log = Join-Path $$env:TEMP '${WORKBARN_FALLBACK_LOG}' }; \
    $$session = '$WorkbarnSessionId'; \
    if (-not $$session) { $$session = 'uninitialized' }; \
    $$message = '${_MESSAGE}'; \
    $$event = 'log'; \
    if ($$message -match '(^|\s)event=([^\s]+)') { $$event = $$Matches[2] } else { $$first = @($$message -split '\s+', 2)[0]; if ($$first -and $$first -notmatch '=') { $$event = $$first } }; \
    $$payload = [ordered]@{ schemaVersion = 1; ts = (Get-Date -Format o); session = $$session; version = '${VERSION}'; arch = '${WORKBARN_TARGET_ARCH}'; updated = ('$WorkbarnIsUpdated' -eq '1'); instDir = '$INSTDIR'; event = $$event; message = $$message }; \
    $$json = $$payload | ConvertTo-Json -Compress -Depth 8; \
    Add-Content -LiteralPath $$log -Encoding UTF8 -Value $$json \
  }"`
  Pop $9
  Pop $9
!macroend

!macro WORKBARN_LOG_JSON_EVENT _EVENT _JSON_FIELDS
  Push $9
  nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -Command "& { \
    $$ErrorActionPreference = 'SilentlyContinue'; \
    $$log = '$WorkbarnSessionLogPath'; \
    if (-not $$log) { $$log = Join-Path $$env:TEMP '${WORKBARN_FALLBACK_LOG}' }; \
    $$session = '$WorkbarnSessionId'; \
    if (-not $$session) { $$session = 'uninitialized' }; \
    $$payload = [ordered]@{ schemaVersion = 1; ts = (Get-Date -Format o); session = $$session; version = '${VERSION}'; arch = '${WORKBARN_TARGET_ARCH}'; updated = ('$WorkbarnIsUpdated' -eq '1'); instDir = '$INSTDIR'; event = '${_EVENT}' }; \
    ${_JSON_FIELDS}; \
    $$json = $$payload | ConvertTo-Json -Compress -Depth 8; \
    Add-Content -LiteralPath $$log -Encoding UTF8 -Value $$json \
  }"`
  Pop $9
  Pop $9
!macroend

!macro WORKBARN_SESSION_BEGIN
  ${GetParameters} $R9
  ClearErrors
  ${GetOptions} $R9 "--installer-log=" $R8
  ${IfNot} ${Errors}
    StrCpy $WorkbarnSessionLogPath $R8
  ${EndIf}
  ClearErrors
  ${GetOptions} $R9 "--installer-session=" $R8
  ${IfNot} ${Errors}
    StrCpy $WorkbarnSessionId $R8
  ${EndIf}

  ${If} $WorkbarnSessionLogPath == ""
    nsExec::ExecToStack `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -Command "$$id = '$WorkbarnSessionId'; if (-not $$id) { $$id = [guid]::NewGuid().ToString('N').Substring(0,12) }; $$stamp = Get-Date -Format 'yyyyMMdd'; $$name = 'workbarn-installer-${VERSION}-' + $$stamp + '-log.jsonl'; $$log = Join-Path $$env:TEMP $$name; [Console]::Out.Write($$id + '|' + $$log)"`
    Pop $WorkbarnSessionLogResult
    Pop $WorkbarnSessionLogResult
    StrCpy $WorkbarnSessionId $WorkbarnSessionLogResult 12
    StrCpy $WorkbarnSessionLogPath $WorkbarnSessionLogResult 1024 13
  ${ElseIf} $WorkbarnSessionId == ""
    nsExec::ExecToStack `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -Command "[Console]::Out.Write([guid]::NewGuid().ToString('N').Substring(0,12))"`
    Pop $WorkbarnSessionLogResult
    Pop $WorkbarnSessionLogResult
    StrCpy $WorkbarnSessionId $WorkbarnSessionLogResult
  ${EndIf}

  ClearErrors
  ${GetOptions} $R9 "--updated" $R8
  StrCpy $WorkbarnIsUpdated "0"
  ${IfNot} ${Errors}
    StrCpy $WorkbarnIsUpdated "1"
  ${EndIf}

  !insertmacro WORKBARN_SLOG "event=session-begin detail=preInit"
!macroend

!macro WORKBARN_LOG_EXTRACT_RESULT _METHOD
  ${IfNot} ${FileExists} "$INSTDIR\Workbarn.exe"
    !insertmacro WORKBARN_FAIL_UX \
      "${WORKBARN_E_EXTRACT_FAILED}" \
      "event=extract result=fail method=${_METHOD} missing=Workbarn.exe" \
      "${WORKBARN_MSG_EXTRACT_FAILED_ZH}" \
      "${WORKBARN_MSG_EXTRACT_FAILED_EN}" \
      "${WORKBARN_MSG_EXTRACT_FAILED_ACTION_ZH}" \
      "${WORKBARN_MSG_EXTRACT_FAILED_ACTION_EN}" \
      "extract result=fail method=${_METHOD} missing=Workbarn.exe instDir=$INSTDIR" \
      "extract result=fail method=${_METHOD} missing=Workbarn.exe instDir=$INSTDIR"
  ${Else}
    !insertmacro WORKBARN_SLOG "event=extract result=ok method=${_METHOD} detail=customFiles_${WORKBARN_TARGET_ARCH}"
  ${EndIf}
!macroend

!macro WORKBARN_SESSION_SUCCESS
  !insertmacro WORKBARN_SLOG "event=session-end result=success detail=customInstall"
!macroend

!endif
