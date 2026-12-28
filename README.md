# FirebaseServer
Firebase Server for my Webpage

## Generate a QR code

Install the Python dependency and run the script from the repository root:

```powershell
python -m pip install -r requirements.txt
python .\generate_qr.py
```

By default, this creates `zoehamilton-qr.png` for `https://zoehamilton.web.app/`.
To encode another URL or choose a different output path, pass them as arguments:

```powershell
python .\generate_qr.py https://example.com/ --output example-qr.png
```
