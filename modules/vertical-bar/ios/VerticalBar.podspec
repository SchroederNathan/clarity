Pod::Spec.new do |s|
  s.name           = 'VerticalBar'
  s.version        = '1.0.0'
  s.summary        = 'Exposes UIKit verticalBarEdge trait for iPhone Duo rail layouts'
  s.description    = 'Exposes UIKit verticalBarEdge trait on iOS 27.1+ for iPhone Duo vertical rail navigation.'
  s.author         = 'Clarity'
  s.homepage       = 'https://clarityapp.expo.app'
  s.platforms      = { :ios => '17.0' }
  s.source         = { :git => '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
  }

  s.source_files = '**/*.{h,m,mm,swift,hpp,cpp}'
end
