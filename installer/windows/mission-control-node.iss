#ifndef MyAppVersion
  #define MyAppVersion "0.1.0"
#endif
#ifndef BinPath
  #define BinPath "..\..\dist-release\mission-control-node-windows-x64.exe"
#endif
#ifndef InstallerDir
  #define InstallerDir "."
#endif

[Setup]
AppId={{8E9D5C4B-2F1A-4D8E-9C3B-7A6F5E4D3C2B}
AppName=Mission Control Node
AppVersion={#MyAppVersion}
AppPublisher=Mission Control
DefaultDirName={localappdata}\Programs\Mission Control Node
DefaultGroupName=Mission Control Node
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
ChangesEnvironment=yes
OutputBaseFilename=mission-control-node-windows-x64-setup
Compression=lzma2
SolidCompression=yes
WizardStyle=modern

[Tasks]
Name: "autostart"; Description: "Start Mission Control Node automatically at Windows sign-in"; Flags: checkedonce
Name: "addtopath"; Description: "Add Mission Control Node to user PATH"; Flags: checkedonce

[Files]
Source: "{#BinPath}"; DestDir: "{app}"; DestName: "mission-control-node.exe"; Flags: ignoreversion
Source: "{#InstallerDir}\run-service.cmd"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#InstallerDir}\start-hidden.vbs"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#InstallerDir}\open-mission-control.vbs"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{group}\Show Mission Control pairing link"; Filename: "wscript.exe"; Parameters: "//B //Nologo ""{app}\open-mission-control.vbs"""; WorkingDir: "{app}"
Name: "{group}\Start Mission Control Node"; Filename: "wscript.exe"; Parameters: "//B //Nologo ""{app}\start-hidden.vbs"""; WorkingDir: "{app}"
Name: "{group}\Uninstall Mission Control Node"; Filename: "{uninstallexe}"

[Registry]
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "MissionControlNode"; ValueData: "wscript.exe //B //Nologo ""{app}\start-hidden.vbs"""; Tasks: autostart; Flags: uninsdeletevalue

[Run]
Filename: "{app}\mission-control-node.exe"; Parameters: "setup --port 3790"; Flags: runhidden waituntilterminated
Filename: "wscript.exe"; Parameters: "//B //Nologo ""{app}\start-hidden.vbs"""; Flags: nowait
Filename: "wscript.exe"; Parameters: "//B //Nologo ""{app}\open-mission-control.vbs"""; Description: "Show the link that pairs this rig PC with Mission Control"; Flags: nowait postinstall skipifsilent

[Code]
procedure StopRunningNode;
var
  ResultCode: Integer;
begin
  Exec('taskkill.exe', '/F /IM mission-control-node.exe', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  StopRunningNode;
  Result := '';
end;

function NormalizeDir(const S: String): String;
begin
  Result := Trim(S);
  while (Length(Result) > 0) and (Result[Length(Result)] = '\') do
    Delete(Result, Length(Result), 1);
end;

procedure AddDirToUserPath(const Dir: String);
var
  CurrentPath, Entry, NormDir, Remaining, Part: String;
  P: Integer;
  Found: Boolean;
begin
  NormDir := Lowercase(NormalizeDir(Dir));
  CurrentPath := '';
  RegQueryStringValue(HKEY_CURRENT_USER, 'Environment', 'Path', CurrentPath);
  Remaining := CurrentPath;
  Found := False;
  while Remaining <> '' do
  begin
    P := Pos(';', Remaining);
    if P > 0 then
    begin
      Part := Copy(Remaining, 1, P - 1);
      Delete(Remaining, 1, P);
    end
    else
    begin
      Part := Remaining;
      Remaining := '';
    end;
    if Lowercase(NormalizeDir(Part)) = NormDir then
    begin
      Found := True;
      Break;
    end;
  end;
  if not Found then
  begin
    Entry := NormalizeDir(Dir);
    if CurrentPath = '' then
      CurrentPath := Entry
    else if CurrentPath[Length(CurrentPath)] = ';' then
      CurrentPath := CurrentPath + Entry
    else
      CurrentPath := CurrentPath + ';' + Entry;
    RegWriteExpandStringValue(HKEY_CURRENT_USER, 'Environment', 'Path', CurrentPath);
  end;
end;

procedure RemoveDirFromUserPath(const Dir: String);
var
  CurrentPath, UpdatedPath, NormDir, Remaining, Part: String;
  P: Integer;
begin
  if not RegQueryStringValue(HKEY_CURRENT_USER, 'Environment', 'Path', CurrentPath) then
    Exit;
  NormDir := Lowercase(NormalizeDir(Dir));
  Remaining := CurrentPath;
  UpdatedPath := '';
  while Remaining <> '' do
  begin
    P := Pos(';', Remaining);
    if P > 0 then
    begin
      Part := Copy(Remaining, 1, P - 1);
      Delete(Remaining, 1, P);
    end
    else
    begin
      Part := Remaining;
      Remaining := '';
    end;
    if (Trim(Part) <> '') and (Lowercase(NormalizeDir(Part)) <> NormDir) then
    begin
      if UpdatedPath = '' then
        UpdatedPath := Part
      else
        UpdatedPath := UpdatedPath + ';' + Part;
    end;
  end;
  RegWriteExpandStringValue(HKEY_CURRENT_USER, 'Environment', 'Path', UpdatedPath);
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssPostInstall then
  begin
    if WizardIsTaskSelected('addtopath') then
      AddDirToUserPath(ExpandConstant('{app}'));
  end;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if CurUninstallStep = usUninstall then
    StopRunningNode
  else if CurUninstallStep = usPostUninstall then
    RemoveDirFromUserPath(ExpandConstant('{app}'));
end;
