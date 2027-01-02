# Exact test names from the two dedicated producer runs. Update alongside the tests.
@{
    Native = @(
        'Deifinu.Tests.App.NativeRdfDesktopContractTests.SharedBinaryFixtureProducesTheSameAssetsListsAndLinksInPreviewAndZip'
        'Deifinu.Tests.App.NativeRdfDesktopContractTests.ImageFreeSelectionExportsButAMissingRequiredImageKeepsTheCurrentViewer'
    )
    Web = @(
        'opens a synthetic CLI archive with the manifest, projection, faceplate and inventory contracts'
        'keeps repeated screen selections and excludes only the requested dependency'
        'rejects unresolved screen filters without publishing or leaving a stage'
        'opens compiled graphics and lists from a folder and ZIP'
        'opens a genuine image-free compiled list selection'
        'opens compiled graphics without lists'
        'opens a compiled selection without graphics or lists'
        'rejects a missing required compiled image for folder and ZIP'
        'reopens compiled nested faceplates with exact links in folder and ZIP'
        'keeps distinct interface event signatures for two versions on the same screen'
    )
}
