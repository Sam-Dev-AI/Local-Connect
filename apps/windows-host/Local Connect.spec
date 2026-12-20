# -*- mode: python ; coding: utf-8 -*-


a = Analysis(
    ['C:/ME/My Projects/Local Transfer/apps/windows-host/desktop.py'],
    pathex=[],
    binaries=[],
    datas=[('C:/ME/My Projects/Local Transfer/apps/web/public/icon-192.png', '.')],
    hiddenimports=[],
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=[],
    noarchive=False,
    optimize=0,
)
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    a.binaries,
    a.datas,
    [],
    name='Local Connect',
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=True,
    upx_exclude=[],
    runtime_tmpdir=None,
    console=False,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
    icon=['C:/ME/My Projects/Local Transfer/apps/windows-host/app.ico'],
)
