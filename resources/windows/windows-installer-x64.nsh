; x64 architecture entry for the NSIS installer.

!include "x64.nsh"

!define WORKBARN_TARGET_ARCH "x64"
!define WORKBARN_RUNTIME_KEY "win32-x64"
!define WORKBARN_EXTRACT_METHOD "7z"

!addincludedir "${PROJECT_DIR}\resources\windows"
!include "installer-common.nsh"

!macro customHeader
  !insertmacro WORKBARN_INSTALLER_CUSTOM_HEADER
!macroend

!macro preInit
  !insertmacro WORKBARN_INSTALLER_PREINIT
!macroend

!macro customFiles_x64
  !insertmacro WORKBARN_LOG_EXTRACT_RESULT "7z"
!macroend

; Architecture guard. Inserted from WORKBARN_INSTALLER_PREINIT (preInit) so it runs before any
; registry mutation, replacing the old .onVerifyInstDir placement which fired after customInit
; had already healed/cleared/repaired an existing install's registry. (Sentry ELECTRON-3BX)
; Rejection policy is unchanged: an x64 build refuses both x86 and ARM64 machines.
!macro WORKBARN_ASSERT_TARGET_ARCH
  Var /GLOBAL WorkbarnActualArch
  ${If} ${IsNativeARM64}
    !insertmacro WORKBARN_DETECT_NATIVE_ARCH $WorkbarnActualArch
    !insertmacro WORKBARN_FAIL_UX \
      "${WORKBARN_E_ARCH_MISMATCH}" \
      "target=x64 actual=$WorkbarnActualArch" \
      "${WORKBARN_MSG_ARCH_MISMATCH_ZH}" \
      "${WORKBARN_MSG_ARCH_MISMATCH_EN}" \
      "${WORKBARN_MSG_ARCH_MISMATCH_ACTION_ZH}" \
      "${WORKBARN_MSG_ARCH_MISMATCH_ACTION_EN}" \
      "target=x64 actual=$WorkbarnActualArch" \
      "target=x64 actual=$WorkbarnActualArch"
  ${ElseIfNot} ${RunningX64}
    !insertmacro WORKBARN_DETECT_NATIVE_ARCH $WorkbarnActualArch
    !insertmacro WORKBARN_FAIL_UX \
      "${WORKBARN_E_ARCH_MISMATCH}" \
      "target=x64 actual=$WorkbarnActualArch" \
      "${WORKBARN_MSG_ARCH_MISMATCH_ZH}" \
      "${WORKBARN_MSG_ARCH_MISMATCH_EN}" \
      "${WORKBARN_MSG_ARCH_MISMATCH_ACTION_ZH}" \
      "${WORKBARN_MSG_ARCH_MISMATCH_ACTION_EN}" \
      "target=x64 actual=$WorkbarnActualArch" \
      "target=x64 actual=$WorkbarnActualArch"
  ${EndIf}
!macroend
