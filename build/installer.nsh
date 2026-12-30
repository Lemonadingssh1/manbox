; 漫匣安装/卸载辅助脚本
; 开始安装或卸载前，检测并关闭正在运行的 Manbox.exe，避免文件占用导致「无法关闭」弹窗

!macro customCheckAppRunning
  ${nsProcess::FindProcess} "${APP_EXECUTABLE_FILENAME}" $R0
  ${If} $R0 == 0
    ${IfNot} ${Silent}
      DetailPrint "检测到漫匣正在运行，正在关闭…"
    ${EndIf}

    ; 先正常关闭，让应用自己保存阅读进度
    ${nsProcess::CloseProcess} "${APP_EXECUTABLE_FILENAME}" $R0
    Sleep 900
    ${nsProcess::FindProcess} "${APP_EXECUTABLE_FILENAME}" $R0

    ; 还没退出就强制结束（最多再等 1.2 秒）
    ${If} $R0 == 0
      ${nsProcess::KillProcess} "${APP_EXECUTABLE_FILENAME}" $R0
      Sleep 800
      ${nsProcess::FindProcess} "${APP_EXECUTABLE_FILENAME}" $R0
    ${EndIf}

    ${If} $R0 == 0
      ${If} ${Silent}
        Abort "安装已取消：漫匣仍在运行，请先关闭漫匣。"
      ${Else}
        MessageBox MB_OK|MB_ICONSTOP "检测到漫匣仍在运行，且无法自动关闭。$\r$\n请手动退出漫匣后，再重新运行安装程序。"
        Abort "安装已取消：请先关闭漫匣。"
      ${EndIf}
    ${Else}
      ${IfNot} ${Silent}
        DetailPrint "漫匣已关闭，继续安装"
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend

; 安装完成后重建快捷方式：图标改用安装目录里的独立 .ico，
; 不再指向 exe 资源，避免 Windows 一直拿旧图标缓存画出四个白角。
!macro customInstall
  CreateShortCut "$DESKTOP\${PRODUCT_NAME}.lnk" "$INSTDIR\${APP_EXECUTABLE_FILENAME}" "" "$INSTDIR\resources\icon.ico" 0
  CreateShortCut "$SMPROGRAMS\${PRODUCT_NAME}.lnk" "$INSTDIR\${APP_EXECUTABLE_FILENAME}" "" "$INSTDIR\resources\icon.ico" 0
  nsExec::ExecToLog '"$SYSDIR\ie4uinit.exe" -show'
!macroend

; 卸载时同样先关掉应用
!macro customUnInit
  ${nsProcess::FindProcess} "${APP_EXECUTABLE_FILENAME}" $R0
  ${If} $R0 == 0
    ${nsProcess::CloseProcess} "${APP_EXECUTABLE_FILENAME}" $R0
    Sleep 900
    ${nsProcess::KillProcess} "${APP_EXECUTABLE_FILENAME}" $R0
    Sleep 500
  ${EndIf}
!macroend
