; Flux's installer and uninstaller look, "Level line": Athion's black, athion.me's two-tone headline on
; every page, and the Athion mark at the start of one level line across the window. While Flux
; installs, uninstalls or updates, that line is the progress bar: it fills white from the mark's
; foot rightward (docs/DESIGN.md, "Installers").
;
; Tauri includes this file near the top of installer.nsi: it is bundle.windows.nsis.installerHooks in
; tauri.conf.json. It only defines things. installer.nsi inserts FLUX_UI_INSTALLER and
; FLUX_UI_UNINSTALLER once Tauri's own defines, variables and languages exist, names our pages where
; MUI's welcome, directory, finish and uninstall-confirm pages were, and inserts FLUX_REINSTALL_PAGE
; in Tauri's "already installed" page.
;
; Layout is in 100% pixels, the pixels the art is drawn in (scripts/installer-art/draw.mjs): a 497 x 361
; client, the pages in its top 314 and the buttons in the strip below. At start the window takes that
; size at the nearest of the art's scales (100, 125, 150 or 200%) and every value v becomes
; (v * scale + 50) / 100 device pixels, as in draw.mjs, so bitmaps and controls meet on the same
; pixels and no bitmap is ever stretched.
;
; The bar is Windows' own progress control, which NSIS drives: its visual style is taken off so it
; takes our two greys, and a window region clips it to exactly the line's rows, from the column where
; the mark's bitmap ends. The mark is drawn so its tail ends there on those rows in the bar's grey,
; with the line's weight a whole number of pixels at each scale; whatever frame Windows draws inside
; the control is outside the region. So the mark's foot runs straight on into the bar.
;
; Windows still draws, in its own dark style: the title bar (made black on Windows 11), the buttons,
; the check boxes, the radio buttons and the folder picker. Their words, sizes and places are ours.
;
; Our words are English LangStrings, and the headlines are bitmaps: Flux's installer has only English.

!include "nsDialogs.nsh"
!include "LogicLib.nsh"
!include "WinMessages.nsh"

; This file's folder, without a trailing separator (makensis gives one on some systems), for the art
; and the fonts beside it.
!searchreplace FLUX_UI_DIR_A "${__FILEDIR__}|" "/|" "|"
!searchreplace FLUX_UI_DIR_B "${FLUX_UI_DIR_A}" "\|" "|"
!searchreplace FLUX_UI_DIR "${FLUX_UI_DIR_B}" "|" ""

; The client at 100%.
!define FLUX_W 497
!define FLUX_H 361
; Where the mark's bitmap and each headline's bitmap sit, top left (draw.mjs: MARK, HEAD).
!define FLUX_MARK_X 20
!define FLUX_MARK_Y 246
!define FLUX_HEAD_X 22
!define FLUX_HEAD_Y 18
; The level line (draw.mjs: LINE): where it starts (the mark's bitmap ends there), where it ends, its
; top row, and its weight in device pixels at each scale (draw.mjs: WEIGHT).
!define FLUX_LINE_X 58
!define FLUX_LINE_END 473
!define FLUX_LINE_Y 270
!define FLUX_WEIGHT_100 2
!define FLUX_WEIGHT_125 2
!define FLUX_WEIGHT_150 3
!define FLUX_WEIGHT_200 4
; Its greys (draw.mjs: BRIGHT, TRACK): the mark, the filled bar and the finished line; the track.
!define FLUX_BRIGHT F2F2F2
!define FLUX_TRACK 383838
; Words set live: a 449 px column at 24.
!define FLUX_TEXT_X 24
!define FLUX_TEXT_W 449
; The button strip: 88 x 28 buttons with their tops at 317, the primary one on the right.
!define FLUX_BUTTON_Y 317
!define FLUX_BUTTON_W 88
!define FLUX_BUTTON_H 28
!define FLUX_PRIMARY_X 385
!define FLUX_SECONDARY_X 289

; The folder line shortens a long path in its middle and shows an & as itself.
!define /math FLUX_PATH_STYLE ${SS_PATHELLIPSIS} | ${SS_NOPREFIX}

; Words on black (SetCtlColors takes RRGGBB): athion.me's 72, 70 and 42% white.
!define FLUX_LABEL B8B8B8
!define FLUX_PATH B3B3B3
!define FLUX_QUIET 6B6B6B

Var FluxScale         ; 100, 125, 150 or 200
Var FluxWeight        ; the level line's weight in device pixels at this scale
Var FluxFace          ; "Inter", or "Segoe UI" if Inter couldn't be loaded
Var FluxFontBody
Var FluxFontSmall
Var FluxFontSystem    ; Segoe UI, for the folder: words we don't write
Var FluxPage
Var FluxPathLabel
Var FluxOpenFlux
Var FluxDesktop

; ${FluxPx} OUT VALUE: VALUE (100% pixels) at this scale, rounded as draw.mjs rounds.
!macro FLUX_PX OUT VALUE
  IntOp ${OUT} ${VALUE} * $FluxScale
  IntOp ${OUT} ${OUT} + 50
  IntOp ${OUT} ${OUT} / 100
!macroend
!define FluxPx "!insertmacro FLUX_PX"

; A font of FACE, SIZE pixels tall at 100%, ClearType.
!macro FLUX_FONT OUT FACE SIZE
  ${FluxPx} $0 ${SIZE}
  IntOp $0 0 - $0
  System::Call 'gdi32::CreateFontW(i r0, i 0, i 0, i 0, i 400, i 0, i 0, i 0, i 1, i 0, i 0, i 5, i 0, w "${FACE}") p .s'
  Pop ${OUT}
!macroend

; Moves the control WINDOW to X Y and sizes it W x H, all in 100% pixels.
!macro FLUX_PLACE WINDOW X Y W H
  ${FluxPx} $1 ${X}
  ${FluxPx} $2 ${Y}
  ${FluxPx} $3 ${W}
  ${FluxPx} $4 ${H}
  System::Call 'user32::SetWindowPos(p ${WINDOW}, p 0, i r1, i r2, i r3, i r4, i 0x34)' ; NOZORDER NOACTIVATE FRAMECHANGED
!macroend

; The window's button ID (1 Next, 2 Cancel, 3 Back) in the strip at X with TEXT, or gone when X is -1.
; NSIS shows, enables and words its buttons on every page change, so each page places them again.
!macro FLUX_BUTTON ID X TEXT
  GetDlgItem $0 $HWNDPARENT ${ID}
  !if "${X}" == "-1"
    ShowWindow $0 ${SW_HIDE}
    System::Call 'user32::SetWindowPos(p r0, p 0, i -4000, i -4000, i 0, i 0, i 0x15)'
  !else
    !insertmacro FLUX_PLACE $0 ${X} ${FLUX_BUTTON_Y} ${FLUX_BUTTON_W} ${FLUX_BUTTON_H}
    SendMessage $0 ${WM_SETTEXT} 0 "STR:${TEXT}"
    ShowWindow $0 ${SW_SHOW}
  !endif
!macroend

; A label on the current nsDialogs page, in COLOR and FONT; OUT gets it (not $1 to $4).
!macro FLUX_TEXT OUT X Y W H COLOR FONT TEXT
  ${FluxPx} $1 ${X}
  ${FluxPx} $2 ${Y}
  ${FluxPx} $3 ${W}
  ${FluxPx} $4 ${H}
  ${NSD_CreateLabel} $1 $2 $3 $4 "${TEXT}"
  Pop ${OUT}
  SetCtlColors ${OUT} ${COLOR} 000000
  SendMessage ${OUT} ${WM_SETFONT} ${FONT} 0
!macroend

; A bitmap from $PLUGINSDIR at X Y (100% pixels) on PARENT, any page; it takes the bitmap's size.
!macro FLUX_BITMAP PARENT X Y FILE
  ${FluxPx} $1 ${X}
  ${FluxPx} $2 ${Y}
  System::Call 'user32::CreateWindowExW(i 0, w "STATIC", p 0, i 0x5000000E, i r1, i r2, i 1, i 1, p ${PARENT}, p 0, p 0, p 0) p .r0'
  LoadAndSetImage /STRINGID $0 ${IMAGE_BITMAP} ${LR_LOADFROMFILE} "$PLUGINSDIR\${FILE}" $1
!macroend

; A check box in Windows' dark style, its words beside it in ours (a themed check box won't take a
; text colour), and the words click it too. Y is the row's top; TOGGLE flips the box.
!macro FLUX_CHECK OUT Y TEXT TOGGLE
  ${FluxPx} $1 ${FLUX_TEXT_X}
  ${FluxPx} $2 ${Y}
  ${FluxPx} $3 16
  ${NSD_CreateCheckbox} $1 $2 $3 $3 ""
  Pop ${OUT}
  System::Call 'uxtheme::SetWindowTheme(p ${OUT}, w "DarkMode_Explorer", p 0)'
  SetCtlColors ${OUT} ${FLUX_LABEL} 000000
  !insertmacro FLUX_TEXT $0 48 ${Y} 400 18 ${FLUX_LABEL} $FluxFontBody "${TEXT}"
  ${NSD_OnClick} $0 ${TOGGLE}
!macroend

; The art at this scale, out of the installer into $PLUGINSDIR as flux-PIECE.bmp.
!macro FLUX_ART PIECE
  ${If} $FluxScale == 100
    File "/oname=$PLUGINSDIR\flux-${PIECE}.bmp" "${FLUX_UI_DIR}\art\${PIECE}-100.bmp"
  ${ElseIf} $FluxScale == 125
    File "/oname=$PLUGINSDIR\flux-${PIECE}.bmp" "${FLUX_UI_DIR}\art\${PIECE}-125.bmp"
  ${ElseIf} $FluxScale == 150
    File "/oname=$PLUGINSDIR\flux-${PIECE}.bmp" "${FLUX_UI_DIR}\art\${PIECE}-150.bmp"
  ${Else}
    File "/oname=$PLUGINSDIR\flux-${PIECE}.bmp" "${FLUX_UI_DIR}\art\${PIECE}-200.bmp"
  ${EndIf}
!macroend

; What the installer and the uninstaller both have. UN is "" or "un.".
!macro FLUX_UI_COMMON UN

  ; As the window is made, before it shows: the scale, the line's weight, the fonts, the art, the
  ; window's size, its black, the title bar, and the buttons' style.
  Function ${UN}FluxGUIInit
    ; The screen's DPI, to the nearest of the art's scales (175% and up use 200%).
    StrCpy $0 0
    System::Call 'user32::GetDpiForWindow(p $HWNDPARENT) i .r0'
    ${If} $0 <= 0
      System::Call 'user32::GetDC(p 0) p .r1'
      System::Call 'gdi32::GetDeviceCaps(p r1, i 88) i .r0'
      System::Call 'user32::ReleaseDC(p 0, p r1)'
    ${EndIf}
    ${If} $0 < 108
      StrCpy $FluxScale 100
      StrCpy $FluxWeight ${FLUX_WEIGHT_100}
    ${ElseIf} $0 < 132
      StrCpy $FluxScale 125
      StrCpy $FluxWeight ${FLUX_WEIGHT_125}
    ${ElseIf} $0 < 156
      StrCpy $FluxScale 150
      StrCpy $FluxWeight ${FLUX_WEIGHT_150}
    ${Else}
      StrCpy $FluxScale 200
      StrCpy $FluxWeight ${FLUX_WEIGHT_200}
    ${EndIf}

    ; Inter, for this process only; Segoe UI if it can't be had.
    InitPluginsDir
    File "/oname=$PLUGINSDIR\flux-inter.ttf" "${FLUX_UI_DIR}\fonts\Inter-Regular.ttf"
    System::Call 'gdi32::AddFontResourceExW(w "$PLUGINSDIR\flux-inter.ttf", i 0x10, p 0) i .r0'
    ${If} $0 > 0
      StrCpy $FluxFace "Inter"
    ${Else}
      StrCpy $FluxFace "Segoe UI"
    ${EndIf}
    !insertmacro FLUX_FONT $FluxFontBody $FluxFace 13
    !insertmacro FLUX_FONT $FluxFontSmall $FluxFace 12
    !insertmacro FLUX_FONT $FluxFontSystem "Segoe UI" 12

    !insertmacro FLUX_ART mark
    !if "${UN}" == ""
      !insertmacro FLUX_ART head-welcome
      !insertmacro FLUX_ART head-installing
      !insertmacro FLUX_ART head-updating
      !insertmacro FLUX_ART head-finish
    !else
      !insertmacro FLUX_ART head-uninstall
      !insertmacro FLUX_ART head-uninstalling
    !endif

    ; The window: 497 x 361 of client at this scale, around the centre it was made at.
    System::Call '*(i, i, i, i) p .r9'
    System::Call 'user32::GetWindowRect(p $HWNDPARENT, p r9)'
    System::Call '*$9(i .r1, i .r2, i .r3, i .r4)'
    System::Call 'user32::GetClientRect(p $HWNDPARENT, p r9)'
    System::Call '*$9(i, i, i .r5, i .r6)'
    System::Free $9
    IntOp $3 $3 - $1
    IntOp $4 $4 - $2
    IntOp $5 $3 - $5
    IntOp $6 $4 - $6
    ${FluxPx} $7 ${FLUX_W}
    ${FluxPx} $8 ${FLUX_H}
    IntOp $7 $7 + $5
    IntOp $8 $8 + $6
    IntOp $0 $3 - $7
    IntOp $0 $0 / 2
    IntOp $1 $1 + $0
    IntOp $0 $4 - $8
    IntOp $0 $0 / 2
    IntOp $2 $2 + $0
    System::Call 'user32::SetWindowPos(p $HWNDPARENT, p 0, i r1, i r2, i r7, i r8, i 0x14)'

    ; Black throughout, and none of MUI's header, lines or branding line.
    SetCtlColors $HWNDPARENT FFFFFF 000000
    ${For} $9 1034 1039
      GetDlgItem $0 $HWNDPARENT $9
      ShowWindow $0 ${SW_HIDE}
    ${Next}
    GetDlgItem $0 $HWNDPARENT 1045
    ShowWindow $0 ${SW_HIDE}
    GetDlgItem $0 $HWNDPARENT 1028
    ShowWindow $0 ${SW_HIDE}
    GetDlgItem $0 $HWNDPARENT 1256
    ShowWindow $0 ${SW_HIDE}

    ; The title bar: dark, and on Windows 11 black with a quiet title and edge.
    System::Call 'dwmapi::DwmSetWindowAttribute(p $HWNDPARENT, i 20, *i 1, i 4) i .r0'
    ${If} $0 <> 0
      System::Call 'dwmapi::DwmSetWindowAttribute(p $HWNDPARENT, i 19, *i 1, i 4)'
    ${EndIf}
    System::Call 'dwmapi::DwmSetWindowAttribute(p $HWNDPARENT, i 35, *i 0x000000, i 4)'
    System::Call 'dwmapi::DwmSetWindowAttribute(p $HWNDPARENT, i 36, *i 0x9E9E9E, i 4)'
    System::Call 'dwmapi::DwmSetWindowAttribute(p $HWNDPARENT, i 34, *i 0x262626, i 4)'

    ; The buttons: Windows' dark style, in our font.
    ${For} $9 1 3
      GetDlgItem $0 $HWNDPARENT $9
      System::Call 'uxtheme::SetWindowTheme(p r0, w "DarkMode_Explorer", p 0)'
      SetCtlColors $0 FFFFFF 000000
      SendMessage $0 ${WM_SETFONT} $FluxFontSmall 0
    ${Next}
  FunctionEnd

  ; $FluxPage fills the client, below the window's buttons, in black.
  Function ${UN}FluxFill
    ${FluxPx} $1 ${FLUX_W}
    ${FluxPx} $2 ${FLUX_H}
    System::Call 'user32::SetWindowPos(p $FluxPage, p 1, i 0, i 0, i r1, i r2, i 0x10)'
    ${NSD_AddStyle} $FluxPage ${WS_CLIPSIBLINGS}
    SetCtlColors $FluxPage "" 000000
  FunctionEnd

  ; A new full-window page in black with the mark at the line's start: $FluxPage. Push the page's
  ; headline ("welcome", "finish", ...) first.
  Function ${UN}FluxPageStart
    Exch $8
    nsDialogs::Create 1044
    Pop $FluxPage
    ${If} $FluxPage == error
      Abort
    ${EndIf}
    Call ${UN}FluxFill
    !insertmacro FLUX_BITMAP $FluxPage ${FLUX_MARK_X} ${FLUX_MARK_Y} flux-mark.bmp
    ${If} $8 != ""
      !insertmacro FLUX_BITMAP $FluxPage ${FLUX_HEAD_X} ${FLUX_HEAD_Y} flux-head-$8.bmp
    ${EndIf}
    Pop $8
  FunctionEnd

  ; The level line at rest on the current nsDialogs page: from the mark's tail to its end, on its own
  ; rows. Push "bright" (the finished page) or "track" (the rest).
  Function ${UN}FluxLine
    Exch $8
    ${FluxPx} $1 ${FLUX_LINE_X}
    ${FluxPx} $2 ${FLUX_LINE_Y}
    ${FluxPx} $3 ${FLUX_LINE_END}
    IntOp $3 $3 - $1
    ${NSD_CreateLabel} $1 $2 $3 $FluxWeight ""
    Pop $0
    ${If} $8 == bright
      SetCtlColors $0 ${FLUX_BRIGHT} ${FLUX_BRIGHT}
    ${Else}
      SetCtlColors $0 ${FLUX_TRACK} ${FLUX_TRACK}
    ${EndIf}
    Pop $8
  FunctionEnd

  ; Installing, updating and uninstalling: NSIS's own page, spread over the client and redrawn as the
  ; others are; its progress control becomes the level line. Push the headline, then call.
  Function ${UN}FluxProgressPage
    Exch $8
    StrCpy $FluxPage $mui.InstFilesPage
    Call ${UN}FluxFill
    !insertmacro FLUX_BITMAP $FluxPage ${FLUX_MARK_X} ${FLUX_MARK_Y} flux-mark.bmp
    !insertmacro FLUX_BITMAP $FluxPage ${FLUX_HEAD_X} ${FLUX_HEAD_Y} flux-head-$8.bmp

    ; The bar: no visual style, so it takes our greys; then one pixel bigger than the line all round
    ; and clipped by a region to exactly the line's rows from the mark's tail on. Whether or not
    ; Windows draws a frame inside a plain progress control, it falls outside the region.
    StrCpy $0 $mui.InstFilesPage.ProgressBar
    System::Call 'uxtheme::SetWindowTheme(p r0, w " ", w " ")'
    ${NSD_RemoveStyle} $0 ${WS_BORDER}
    ${NSD_RemoveExStyle} $0 0x00020200 ; WS_EX_STATICEDGE, WS_EX_CLIENTEDGE
    SendMessage $0 ${PBM_SETBARCOLOR} 0 0x${FLUX_BRIGHT}
    SendMessage $0 ${PBM_SETBKCOLOR} 0 0x${FLUX_TRACK}
    ${FluxPx} $1 ${FLUX_LINE_X}
    ${FluxPx} $2 ${FLUX_LINE_Y}
    ${FluxPx} $3 ${FLUX_LINE_END}
    IntOp $3 $3 - $1
    IntOp $1 $1 - 1
    IntOp $2 $2 - 1
    IntOp $3 $3 + 2
    IntOp $4 $FluxWeight + 2
    System::Call 'user32::SetWindowPos(p r0, p 0, i r1, i r2, i r3, i r4, i 0x34)'
    IntOp $5 $3 - 1
    IntOp $6 $4 - 1
    System::Call 'gdi32::CreateRectRgn(i 1, i 1, i r5, i r6) p .r7'
    System::Call 'user32::SetWindowRgn(p r0, p r7, i 1)'

    ; NSIS's status line (the file being copied) stays hidden, as does its file list; the page has
    ; no buttons. If something fails, Esc, Enter and the window's close button all close it.
    ShowWindow $mui.InstFilesPage.Text ${SW_HIDE}
    !insertmacro FLUX_BUTTON 3 -1 ""
    !insertmacro FLUX_BUTTON 1 -1 ""
    !insertmacro FLUX_BUTTON 2 -1 ""
    Pop $8
  FunctionEnd

!macroend

!macro FLUX_UI_INSTALLER
  LangString fluxInstall ${LANG_ENGLISH} "Install"
  LangString fluxNext ${LANG_ENGLISH} "Next"
  LangString fluxCancel ${LANG_ENGLISH} "Cancel"
  LangString fluxDone ${LANG_ENGLISH} "Done"
  LangString fluxChange ${LANG_ENGLISH} "Change…"
  LangString fluxChooseFolder ${LANG_ENGLISH} "Choose where to install ${PRODUCTNAME}."
  LangString fluxInstallsTo ${LANG_ENGLISH} "Installs to"
  LangString fluxOpen ${LANG_ENGLISH} "Open ${PRODUCTNAME}"
  LangString fluxDesktop ${LANG_ENGLISH} "Add ${PRODUCTNAME} to the desktop"
  LangString fluxUninstall ${LANG_ENGLISH} "Uninstall"
  LangString fluxDeleteData ${LANG_ENGLISH} "Also delete its settings and data"

  !insertmacro FLUX_UI_COMMON ""

  ; The first page: the headline, where Flux goes (Change... picks another folder), the line at rest,
  ; and Install. It stands in for MUI's welcome page and the directory page.
  Function FluxWelcome
    Call SkipIfPassive
    Push welcome
    Call FluxPageStart

    ; "Installs to" and the folder on one line: the words in Inter, the folder (not our words) in
    ; Segoe UI right after them, its baseline on theirs.
    StrCpy $5 "$(fluxInstallsTo) "
    StrLen $6 $5
    System::Call 'user32::GetDC(p 0) p .r7'
    System::Call 'gdi32::SelectObject(p r7, p $FluxFontSmall) p .r8'
    System::Call '*(i 0, i 0) p .r9'
    System::Call 'gdi32::GetTextExtentPoint32W(p r7, w r5, i r6, p r9)'
    System::Call '*$9(i .r6, i)'
    System::Free $9
    System::Alloc 64
    Pop $9
    System::Call 'gdi32::GetTextMetricsW(p r7, p r9)'
    System::Call '*$9(i, i .r5)'
    System::Call 'gdi32::SelectObject(p r7, p $FluxFontSystem)'
    System::Call 'gdi32::GetTextMetricsW(p r7, p r9)'
    System::Call '*$9(i, i .r4)'
    System::Free $9
    System::Call 'gdi32::SelectObject(p r7, p r8)'
    System::Call 'user32::ReleaseDC(p 0, p r7)'
    IntOp $5 $5 - $4          ; how much lower the folder's top sits to share the baseline
    ${FluxPx} $1 ${FLUX_TEXT_X}
    ${FluxPx} $2 212
    ${FluxPx} $4 18
    ${NSD_CreateLabel} $1 $2 $6 $4 "$(fluxInstallsTo)"
    Pop $0
    SetCtlColors $0 ${FLUX_QUIET} 000000
    SendMessage $0 ${WM_SETFONT} $FluxFontSmall 0
    IntOp $1 $1 + $6
    IntOp $2 $2 + $5
    ${FluxPx} $3 ${FLUX_TEXT_W}
    IntOp $3 $3 - $6
    ${NSD_CreateLabel} $1 $2 $3 $4 "$INSTDIR"
    Pop $FluxPathLabel
    SetCtlColors $FluxPathLabel ${FLUX_PATH} 000000
    SendMessage $FluxPathLabel ${WM_SETFONT} $FluxFontSystem 0
    ${NSD_AddStyle} $FluxPathLabel ${FLUX_PATH_STYLE}

    Push track
    Call FluxLine

    ${FluxPx} $1 ${FLUX_TEXT_X}
    ${FluxPx} $2 ${FLUX_BUTTON_Y}
    ${FluxPx} $3 84
    ${FluxPx} $4 ${FLUX_BUTTON_H}
    ${NSD_CreateButton} $1 $2 $3 $4 "$(fluxChange)"
    Pop $0
    System::Call 'uxtheme::SetWindowTheme(p r0, w "DarkMode_Explorer", p 0)'
    SendMessage $0 ${WM_SETFONT} $FluxFontSmall 0
    ${NSD_OnClick} $0 FluxChangeFolder

    !insertmacro FLUX_BUTTON 3 -1 ""
    !insertmacro FLUX_BUTTON 2 ${FLUX_SECONDARY_X} "$(fluxCancel)"
    ; Install, or Next when the next page asks what to do about the copy already installed.
    ReadRegStr $5 SHCTX "${UNINSTKEY}" "UninstallString"
    ${If} $5 == ""
      !insertmacro FLUX_BUTTON 1 ${FLUX_PRIMARY_X} "$(fluxInstall)"
    ${Else}
      !insertmacro FLUX_BUTTON 1 ${FLUX_PRIMARY_X} "$(fluxNext)"
    ${EndIf}
    nsDialogs::Show
  FunctionEnd

  Function FluxWelcomeLeave
  FunctionEnd

  ; Change...: a folder picked; Flux goes in its own folder inside it, as NSIS's directory page does.
  Function FluxChangeFolder
    Pop $0
    nsDialogs::SelectFolderDialog "$(fluxChooseFolder)" "$INSTDIR"
    Pop $0
    ${If} $0 != error
    ${AndIf} $0 != ""
      StrLen $1 "${PRODUCTNAME}"
      IntOp $1 0 - $1
      StrCpy $2 $0 "" $1
      ${If} $2 != "${PRODUCTNAME}"
        StrCpy $3 $0 1 -1
        ${If} $3 == "\"
          StrCpy $0 "$0${PRODUCTNAME}"
        ${Else}
          StrCpy $0 "$0\${PRODUCTNAME}"
        ${EndIf}
      ${EndIf}
      StrCpy $INSTDIR $0
      SendMessage $FluxPathLabel ${WM_SETTEXT} 0 "STR:$INSTDIR"
    ${EndIf}
  FunctionEnd

  ; Installing, or Updating when the updater runs us (/UPDATE); it moves on to the finish page by
  ; itself, as MUI's NOAUTOCLOSE no longer holds it.
  Function FluxInstFilesShow
    SetAutoClose true
    ${If} $UpdateMode = 1
      Push updating
    ${Else}
      Push installing
    ${EndIf}
    Call FluxProgressPage
  FunctionEnd

  ; The last page: Open Flux and Add Flux to the desktop (both ticked, as before), the line full, and
  ; Done. It stands in for MUI's finish page and does what its two check boxes did.
  Function FluxFinish
    Call SkipIfPassive
    Push finish
    Call FluxPageStart
    !insertmacro FLUX_CHECK $FluxOpenFlux 74 "$(fluxOpen)" FluxToggleOpen
    !insertmacro FLUX_CHECK $FluxDesktop 102 "$(fluxDesktop)" FluxToggleDesktop
    ${NSD_Check} $FluxOpenFlux
    ${NSD_Check} $FluxDesktop
    Push bright
    Call FluxLine
    !insertmacro FLUX_BUTTON 3 -1 ""
    !insertmacro FLUX_BUTTON 2 -1 ""
    !insertmacro FLUX_BUTTON 1 ${FLUX_PRIMARY_X} "$(fluxDone)"
    nsDialogs::Show
  FunctionEnd

  Function FluxFinishLeave
    ${NSD_GetState} $FluxOpenFlux $5
    ${NSD_GetState} $FluxDesktop $6
    ${If} $6 == ${BST_CHECKED}
      Call CreateOrUpdateDesktopShortcut
    ${EndIf}
    ${If} $5 == ${BST_CHECKED}
      Call RunMainBinary
    ${EndIf}
  FunctionEnd

  Function FluxToggleOpen
    Pop $0
    ${NSD_GetState} $FluxOpenFlux $0
    ${If} $0 == ${BST_CHECKED}
      ${NSD_Uncheck} $FluxOpenFlux
    ${Else}
      ${NSD_Check} $FluxOpenFlux
    ${EndIf}
  FunctionEnd

  Function FluxToggleDesktop
    Pop $0
    ${NSD_GetState} $FluxDesktop $0
    ${If} $0 == ${BST_CHECKED}
      ${NSD_Uncheck} $FluxDesktop
    ${Else}
      ${NSD_Check} $FluxDesktop
    ${EndIf}
  FunctionEnd

  ; The words of Tauri's "already installed" choices pick them too.
  Function FluxChoose1
    Pop $0
    SendMessage $R2 ${BM_SETCHECK} ${BST_CHECKED} 0
    SendMessage $R3 ${BM_SETCHECK} ${BST_UNCHECKED} 0
    Call PageReinstallUpdateSelection
  FunctionEnd

  Function FluxChoose2
    Pop $0
    System::Call 'user32::IsWindowEnabled(p $R3) i .r0'
    ${If} $0 <> 0
      SendMessage $R3 ${BM_SETCHECK} ${BST_CHECKED} 0
      SendMessage $R2 ${BM_SETCHECK} ${BST_UNCHECKED} 0
      Call PageReinstallUpdateSelection
    ${EndIf}
  FunctionEnd

  Function .onGUIEnd
    System::Call 'gdi32::RemoveFontResourceExW(w "$PLUGINSDIR\flux-inter.ttf", i 0x10, p 0)'
  FunctionEnd
!macroend

; Tauri's "already installed" page, in our look: $R1 holds what's installed and what to do (Tauri's
; words), $R2 and $R3 the two choices' words. They come back as the two radio buttons, as Tauri's
; page left them, so its own code after this, and its leave function, work as before.
!macro FLUX_REINSTALL_PAGE
  Push ""
  Call FluxPageStart
  ${FluxPx} $1 ${FLUX_TEXT_X}
  ${FluxPx} $2 24
  ${FluxPx} $3 ${FLUX_TEXT_W}
  ${FluxPx} $4 96
  ${NSD_CreateLabel} $1 $2 $3 $4 $R1
  Pop $0
  SetCtlColors $0 ${FLUX_LABEL} 000000
  SendMessage $0 ${WM_SETFONT} $FluxFontBody 0

  ${FluxPx} $1 ${FLUX_TEXT_X}
  ${FluxPx} $3 16
  ${FluxPx} $2 150
  ${NSD_CreateFirstRadioButton} $1 $2 $3 $3 ""
  Pop $5
  ${FluxPx} $2 178
  ${NSD_CreateRadioButton} $1 $2 $3 $3 ""
  Pop $6
  System::Call 'uxtheme::SetWindowTheme(p r5, w "DarkMode_Explorer", p 0)'
  System::Call 'uxtheme::SetWindowTheme(p r6, w "DarkMode_Explorer", p 0)'
  SetCtlColors $5 ${FLUX_LABEL} 000000
  SetCtlColors $6 ${FLUX_LABEL} 000000
  !insertmacro FLUX_TEXT $7 48 150 425 18 ${FLUX_LABEL} $FluxFontBody $R2
  ${NSD_OnClick} $7 FluxChoose1
  !insertmacro FLUX_TEXT $8 48 178 425 18 ${FLUX_LABEL} $FluxFontBody $R3
  ${NSD_OnClick} $8 FluxChoose2
  StrCpy $R2 $5
  StrCpy $R3 $6

  Push track
  Call FluxLine
  !insertmacro FLUX_BUTTON 3 -1 ""
  !insertmacro FLUX_BUTTON 2 ${FLUX_SECONDARY_X} "$(fluxCancel)"
  !insertmacro FLUX_BUTTON 1 ${FLUX_PRIMARY_X} "$(fluxNext)"
!macroend

!macro FLUX_UI_UNINSTALLER
  !insertmacro FLUX_UI_COMMON "un."

  ; The uninstaller's first page: the headline (what goes and what stays), Tauri's "delete the app
  ; data" choice (unticked, as before), the line at rest, and Uninstall. It stands in for MUI's
  ; confirm page.
  Function un.FluxConfirm
    Call un.SkipIfPassive
    Push uninstall
    Call un.FluxPageStart
    !insertmacro FLUX_CHECK $DeleteAppDataCheckbox 196 "$(fluxDeleteData)" un.FluxToggleData
    Push track
    Call un.FluxLine
    !insertmacro FLUX_BUTTON 3 -1 ""
    !insertmacro FLUX_BUTTON 2 ${FLUX_SECONDARY_X} "$(fluxCancel)"
    !insertmacro FLUX_BUTTON 1 ${FLUX_PRIMARY_X} "$(fluxUninstall)"
    nsDialogs::Show
  FunctionEnd

  Function un.FluxConfirmLeave
    ${NSD_GetState} $DeleteAppDataCheckbox $DeleteAppDataCheckboxState
  FunctionEnd

  Function un.FluxToggleData
    Pop $0
    ${NSD_GetState} $DeleteAppDataCheckbox $0
    ${If} $0 == ${BST_CHECKED}
      ${NSD_Uncheck} $DeleteAppDataCheckbox
    ${Else}
      ${NSD_Check} $DeleteAppDataCheckbox
    ${EndIf}
  FunctionEnd

  ; Uninstalling: the line fills, and the window closes itself when it's done.
  Function un.FluxUninstFilesShow
    SetAutoClose true
    Push uninstalling
    Call un.FluxProgressPage
  FunctionEnd

  Function un.onGUIEnd
    System::Call 'gdi32::RemoveFontResourceExW(w "$PLUGINSDIR\flux-inter.ttf", i 0x10, p 0)'
  FunctionEnd
!macroend
