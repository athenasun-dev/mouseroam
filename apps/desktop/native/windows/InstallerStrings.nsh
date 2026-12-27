; SPDX-License-Identifier: MPL-2.0
; Keyboard accelerators for standard actions come from NSIS. Installer-specific
; strings use the same set of locales as the desktop UI.
!macro CopyFor LANG TAGLINE MODE KEEP WHERE UPDATE CLOSE WAIT INVALID FAILED BACKUP LOGIN REMOVE BUSY
    LangString Tagline ${LANG} "${TAGLINE}"
    LangString InstallForMe ${LANG} "${MODE}"
    LangString UpgradeForMe ${LANG} "${KEEP}"
    LangString Location ${LANG} "${WHERE}"
    LangString Update ${LANG} "${UPDATE}"
    LangString QuitApp ${LANG} "${CLOSE}"
    LangString StillOpen ${LANG} "${WAIT}"
    LangString BadLocation ${LANG} "${INVALID}"
    LangString NotComplete ${LANG} "${FAILED}"
    LangString BackupPath ${LANG} "${BACKUP}"
    LangString LoginWarning ${LANG} "${LOGIN}"
    LangString KeepOnRemove ${LANG} "${REMOVE}"
    LangString SetupBusy ${LANG} "${BUSY}"
!macroend

!insertmacro CopyFor ${LANG_ENGLISH} \
    "One keyboard and mouse across computers" \
    "Install for this Windows account. Your pairings, settings and startup preference will carry over." \
    "Update MouseRoam in place. Your pairings, settings and startup preference will carry over." \
    "Install location" "Update" \
    "MouseRoam is running. Wait for file transfers to finish. Quit MouseRoam and continue?" \
    "Quit MouseRoam from the system tray and try again." \
    "This folder could not be verified. Choose an empty local folder or check your previous installation." \
    "The operation could not be completed. Check available space and folder permissions, then try again." \
    "Previous folder saved here" \
    "Check launch at login in MouseRoam. Setup could not confirm the startup path." \
    "Remove MouseRoam and its startup entry for this installation? Pairings and settings will be kept." \
    "Another MouseRoam installer is running."
!insertmacro CopyFor ${LANG_SIMPCHINESE} \
    "一套键鼠，自由跨屏" \
    "仅为当前 Windows 用户安装。已有配对、设置和自启动状态将保留。" \
    "将在原位置更新 MouseRoam，保留已有配对、设置和自启动状态。" \
    "安装位置" "立即更新" \
    "MouseRoam 正在运行。请等文件传输结束后再继续。现在退出 MouseRoam 并继续吗？" \
    "请先从系统托盘退出 MouseRoam，再重试。" \
    "无法确认此目录可安全使用。请选择空的本地文件夹，或检查原安装目录。" \
    "未能完成操作。请检查磁盘空间和文件夹权限后重试。" \
    "已保留原文件夹" \
    "无法确认启动路径。请打开 MouseRoam，检查「开机自动启动」。" \
    "卸载 MouseRoam 并移除此安装位置的自启动项吗？配对和设置会保留。" \
    "另一个 MouseRoam 安装程序正在运行。"
!insertmacro CopyFor ${LANG_TRADCHINESE} \
    "一組鍵盤滑鼠，自由跨螢幕" \
    "僅為目前的 Windows 使用者安裝。保留原有的配對、設定和自動啟動狀態。" \
    "將在原位置更新 MouseRoam，保留原有的配對、設定和自動啟動狀態。" \
    "安裝位置" "立即更新" \
    "MouseRoam 正在執行。請等檔案傳輸完成。現在結束 MouseRoam 並繼續嗎？" \
    "請從系統匣結束 MouseRoam，然後再試一次。" \
    "無法確認此目錄是否安全。請選擇本機空白資料夾，或檢查原安裝目錄。" \
    "無法完成操作。請檢查磁碟空間和資料夾權限後再試一次。" \
    "已保留原資料夾" \
    "無法確認啟動位置。請開啟 MouseRoam 並檢查自動啟動設定。" \
    "移除 MouseRoam 和此安裝位置的自動啟動項目嗎？配對和設定將保留。" \
    "另一個 MouseRoam 安裝程式正在執行。"
!insertmacro CopyFor ${LANG_JAPANESE} \
    "1 組のキーボードとマウスで複数の PC を操作" \
    "現在の Windows ユーザーにのみインストールします。ペアリング、設定、自動起動の状態は引き継がれます。" \
    "現在の場所で MouseRoam を更新します。ペアリング、設定、自動起動の状態は引き継がれます。" \
    "インストール先" "更新" \
    "MouseRoam が起動中です。ファイル転送の完了をお待ちください。MouseRoam を終了して続行しますか？" \
    "タスクトレイから MouseRoam を終了し、もう一度お試しください。" \
    "フォルダーを確認できません。ローカルの空のフォルダーを選ぶか、以前のインストール先を確認してください。" \
    "操作を完了できません。ディスクの空き容量とフォルダーのアクセス権を確認してください。" \
    "以前のフォルダーの保存先" \
    "起動パスを確認できません。MouseRoam で自動起動の設定を確認してください。" \
    "MouseRoam とこの場所の自動起動項目を削除しますか？ ペアリングと設定は保持されます。" \
    "別の MouseRoam インストーラーが起動中です。"
!insertmacro CopyFor ${LANG_KOREAN} \
    "키보드와 마우스 한 세트로 여러 컴퓨터 제어" \
    "현재 Windows 사용자에게만 설치합니다. 페어링, 설정 및 자동 시작 상태는 유지됩니다." \
    "기존 위치에서 MouseRoam을 업데이트합니다. 페어링, 설정 및 자동 시작 상태는 유지됩니다." \
    "설치 위치" "업데이트" \
    "MouseRoam이 실행 중입니다. 파일 전송이 끝날 때까지 기다려 주세요. MouseRoam을 종료하고 계속할까요?" \
    "시스템 트레이에서 MouseRoam을 종료한 후 다시 시도하세요." \
    "폴더를 확인할 수 없습니다. 비어 있는 로컬 폴더를 선택하거나 기존 설치 위치를 확인하세요." \
    "작업을 완료할 수 없습니다. 디스크 공간과 폴더 권한을 확인하고 다시 시도하세요." \
    "기존 폴더 저장 위치" \
    "시작 경로를 확인할 수 없습니다. MouseRoam에서 자동 시작 설정을 확인하세요." \
    "MouseRoam과 해당 위치의 자동 시작 항목을 제거할까요? 페어링과 설정은 유지됩니다." \
    "다른 MouseRoam 설치 프로그램이 실행 중입니다."
!insertmacro CopyFor ${LANG_GERMAN} \
    "Eine Tastatur und Maus für mehrere Computer" \
    "Nur für dieses Windows-Konto installieren. Kopplungen, Einstellungen und Autostart bleiben erhalten." \
    "MouseRoam am bisherigen Ort aktualisieren. Kopplungen, Einstellungen und Autostart bleiben erhalten." \
    "Installationsordner" "Aktualisieren" \
    "MouseRoam läuft. Warten Sie, bis alle Übertragungen abgeschlossen sind. MouseRoam beenden und fortfahren?" \
    "Beenden Sie MouseRoam im Infobereich und versuchen Sie es erneut." \
    "Der Ordner konnte nicht geprüft werden. Wählen Sie einen leeren lokalen Ordner oder prüfen Sie die bisherige Installation." \
    "Vorgang fehlgeschlagen. Prüfen Sie den freien Speicherplatz und die Ordnerberechtigungen." \
    "Bisheriger Ordner gesichert unter" \
    "Startpfad unklar. Bitte prüfen Sie den Autostart in MouseRoam." \
    "MouseRoam und den Autostarteintrag für diese Installation entfernen? Kopplungen und Einstellungen bleiben erhalten." \
    "Ein anderes MouseRoam-Installationsprogramm läuft bereits."
!insertmacro CopyFor ${LANG_FRENCH} \
    "Un clavier et une souris pour plusieurs ordinateurs" \
    "Installer pour ce compte Windows uniquement. Les associations, les réglages et le choix de démarrage seront conservés." \
    "Mettre à jour MouseRoam au même endroit. Les associations, les réglages et le choix de démarrage seront conservés." \
    "Dossier d’installation" "Mettre à jour" \
    "MouseRoam est ouvert. Attendez la fin des transferts. Quitter MouseRoam et continuer ?" \
    "Quittez MouseRoam depuis la zone de notification et réessayez." \
    "Impossible de vérifier ce dossier. Sélectionnez un dossier local vide ou vérifiez l’installation précédente." \
    "Échec de l’opération. Vérifiez les autorisations du dossier et l’espace disque disponible." \
    "Dossier précédent conservé ici" \
    "Chemin de démarrage non confirmé. Vérifiez le démarrage automatique dans MouseRoam." \
    "Supprimer MouseRoam et le démarrage automatique de cette installation ? Les associations et les réglages seront conservés." \
    "Une autre installation de MouseRoam est en cours."
!insertmacro CopyFor ${LANG_SPANISH} \
    "Un teclado y un ratón para varios equipos" \
    "Instala solo para esta cuenta de Windows. Se conservan los emparejamientos, los ajustes y el inicio automático." \
    "Actualiza MouseRoam en la misma carpeta. Se conservan los emparejamientos, los ajustes y el inicio automático." \
    "Carpeta de instalación" "Actualizar" \
    "MouseRoam está abierto. Espera a que terminen las transferencias. ¿Cerrar MouseRoam y continuar?" \
    "Cierra MouseRoam desde la bandeja del sistema e inténtalo de nuevo." \
    "No se pudo verificar la carpeta. Elige una carpeta local vacía o revisa la instalación anterior." \
    "La operación no se completó. Comprueba el espacio disponible y los permisos de la carpeta." \
    "Carpeta anterior guardada aquí" \
    "No se pudo confirmar la ruta de inicio. Revisa el inicio automático en MouseRoam." \
    "¿Eliminar MouseRoam y el inicio automático de esta instalación? Se conservarán los emparejamientos y los ajustes." \
    "Hay otro instalador de MouseRoam en ejecución."
!insertmacro CopyFor ${LANG_PORTUGUESEBR} \
    "Um teclado e um mouse para vários computadores" \
    "Instale apenas para esta conta do Windows. Os pareamentos, as configurações e a inicialização automática serão mantidos." \
    "Atualize o MouseRoam na mesma pasta. Os pareamentos, as configurações e a inicialização automática serão mantidos." \
    "Pasta de instalação" "Atualizar" \
    "O MouseRoam está aberto. Aguarde o fim das transferências. Fechar o MouseRoam e continuar?" \
    "Feche o MouseRoam pela bandeja do sistema e tente novamente." \
    "Não foi possível verificar a pasta. Escolha uma pasta local vazia ou confira a instalação anterior." \
    "Operação incompleta. Confira o espaço em disco e as permissões da pasta." \
    "Pasta anterior salva aqui" \
    "O caminho de inicialização não foi confirmado. Confira a inicialização automática no MouseRoam." \
    "Remover o MouseRoam e a inicialização automática desta instalação? Os pareamentos e ajustes serão mantidos." \
    "Outro instalador do MouseRoam já está em execução."
