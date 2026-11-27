#!/usr/bin/env python3
"""
patch_oplus.py - Universal Binary & ASAR Patcher for O+ Connect on Linux/Wine
Author: Google Deepmind Antigravity Pair Programmer
"""

import os
import shutil
import sys

def replace_same_len(data, target, repl_base, comment_pad=True):
    """Replace target bytes in-place preserving exact archive byte length."""
    if target not in data:
        return data, False
    pad_len = len(target) - len(repl_base)
    if comment_pad:
        assert pad_len >= 4, "Replacement too long for comment padding"
        repl = repl_base + b"/*" + b"A" * (pad_len - 4) + b"*/"
    else:
        assert pad_len >= 0, "Replacement too long"
        repl = repl_base + b" " * pad_len
    assert len(repl) == len(target)
    return data.replace(target, repl, 1), True

def patch_app(app_dir):
    print(f"[*] Bat dau qua trinh va O+ Connect tai: {app_dir}")
    if not os.path.isdir(app_dir):
        print(f"[-] Loi: Thu muc khong ton tai: {app_dir}")
        sys.exit(1)

    # --- 1. Xu ly toastNotification.dll ---
    toast_dll = os.path.join(app_dir, "toastNotification.dll")
    if os.path.exists(toast_dll):
        bak_file = toast_dll + ".bak"
        if os.path.exists(bak_file):
            os.remove(bak_file)
        os.rename(toast_dll, bak_file)
        print("[+] Da doi ten toastNotification.dll -> .bak (Tranh crash WinRT toast)")
    else:
        print("[i] toastNotification.dll da duoc xu ly hoac khong ton tai")

    # --- 2. Va pantaChannelService.exe ---
    panta_exe = os.path.join(app_dir, "daemon", "pantaChannelService.exe")
    if os.path.exists(panta_exe):
        with open(panta_exe, "rb") as f:
            data = bytearray(f.read())

        # 2.1 Patch Minidump DLL import
        target_dll = b"api-ms-win-core-debug-minidump-l1-1-0.dll"
        repl_dll = b"dbghelp.dll\x00" + b"\x00" * (len(target_dll) - len(b"dbghelp.dll\x00"))
        if target_dll in data:
            data = data.replace(target_dll, repl_dll)
            print("[+] Da patch minidump DLL import sang dbghelp.dll")

        # 2.2 Patch RadioManager::enumerateRadios (Pattern: 48 89 5c 24 08 55 56 57 41 54 41 55 41 56 41 57 48 8d 6c 24 d9 48 81 ec a0 00 00 00)
        pat1 = bytes.fromhex("48 89 5c 24 08 55 56 57 41 54 41 55 41 56 41 57 48 8d 6c 24 d9 48 81 ec a0 00 00 00")
        pos1 = data.find(pat1)
        if pos1 != -1:
            data[pos1] = 0xc3  # ret
            print(f"[+] Da patch RadioManager tai offset 0x{pos1:x} -> ret (0xc3)")
        else:
            print("[i] Khong tim thay pattern RadioManager (co the da duoc patch)")

        # 2.3 Patch WindowsWiFiDirect::closeCoroutine (Pattern: 48 89 54 24 10 48 83 ec 38 41 ba 58 00 00 00 4e 89 4c 12 01)
        pat2 = bytes.fromhex("48 89 54 24 10 48 83 ec 38 41 ba 58 00 00 00 4e 89 4c 12 01")
        pos2 = data.find(pat2)
        if pos2 != -1:
            data[pos2] = 0xc3  # ret
            print(f"[+] Da patch closeCoroutine tai offset 0x{pos2:x} -> ret (0xc3)")
        else:
            print("[i] Khong tim thay pattern closeCoroutine (co the da duoc patch)")

        with open(panta_exe, "wb") as f:
            f.write(data)
        print("[+] Da luu ban va daemon/pantaChannelService.exe thanh cong")

    # --- 3. Va resources/app.asar (SSID check + netfix.js Hotspot auto-recovery) ---
    asar_file = os.path.join(app_dir, "resources", "app.asar")
    if os.path.exists(asar_file):
        with open(asar_file, "rb") as f:
            asar_data = f.read()

        changed = False
        # 3.1 Main process getWifiSSID
        t_main = b'try{T();let t=(await s.wifiConnections())[0].ssid;0===t.trim().length&&(l.info(E,"ssid get fail, use cmd!"),t=await this.getCurrentWiFiSSID(),console.error("ssid===1: "+t),l.info(E,"ssid is: "+t)),e(t)}catch(e){t(e)}}'
        r_main = b'try{let n=await s.wifiConnections();let a=(n&&n[0]&&n[0].ssid)?n[0].ssid:"WLAN";e(a)}catch(n){e("WLAN")}'
        asar_data, ok = replace_same_len(asar_data, t_main, r_main, comment_pad=True)
        if ok:
            print("[+] Da patch main getWifiSSID trong app.asar")
            changed = True

        # 3.2 Renderer process getWifiSSID (home/index.vue)
        t_ren = b'try{a();const V=await R.wifiConnections();let N=V[0].ssid;0===N.trim().length&&(n.info(Z,"ssid get fail, use cmd!"),N=await this.getCurrentWiFiSSID(),console.error(`ssid===1: ${N}`),n.info(Z,`ssid is: ${N}`)),A(N)}catch(err){V(err)}'
        r_ren = b'try{let e=await R.wifiConnections();A(e&&e[0]&&e[0].ssid?e[0].ssid:"WLAN")}catch(e){A("WLAN")}'
        asar_data, ok = replace_same_len(asar_data, t_ren, r_ren, comment_pad=True)
        if ok:
            print("[+] Da patch renderer getWifiSSID trong app.asar")
            changed = True

        # 3.3 Hook netfix.js vao app.whenReady()
        t_hook = b'N.logger.info(w,"#init local Http# available port is "+e),'
        r_hook = b'try{require(process.resourcesPath+"/netfix")}catch(_){};'
        asar_data, ok = replace_same_len(asar_data, t_hook, r_hook, comment_pad=False)
        if ok:
            print("[+] Da gan hook netfix.js vao background.js")
            changed = True

        if changed:
            with open(asar_file, "wb") as f:
                f.write(asar_data)

    # Copy netfix.js vao resources/
    src_netfix = os.path.join(os.path.dirname(os.path.abspath(__file__)), "netfix.js")
    dst_netfix = os.path.join(app_dir, "resources", "netfix.js")
    if os.path.exists(src_netfix):
        shutil.copy2(src_netfix, dst_netfix)
        print("[+] Da cai dat netfix.js (Hotspot & Wi-Fi auto-recovery)")

    print("[*] Hoan tat toan bo cac buoc va loi cho O+ Connect!")

if __name__ == "__main__":
    app_dir = sys.argv[1] if len(sys.argv) > 1 else "."
    patch_app(app_dir)
